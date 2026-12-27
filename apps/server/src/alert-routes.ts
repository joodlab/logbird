import { isDeepStrictEqual } from 'node:util';
import { alertGroups, alertMinutes, compileAlertQuery } from '@logbird/clickhouse';
import {
  type AlertCondition,
  type AlertOverview,
  type AlertState,
  acknowledgeAlertResponseSchema,
  acknowledgeAlertSchema,
  alertCondition,
  alertConditionSchema,
  alertIncidentListSchema,
  alertIncidentQuerySchema,
  alertOverviewSchema,
  alertPreviewQuerySchema,
  alertPreviewSchema,
  alertRuleListSchema,
  alertRuleSchema,
  alertStateSchema,
  alertTestResponseSchema,
  createAlertRuleSchema,
  DEFAULT_CAPTURE_STALE_MINUTES,
  storedWebhookScope,
  updateAlertRuleSchema,
} from '@logbird/contracts';
import { type AlertRule, type Prisma, prisma, type WebhookEndpoint } from '@logbird/database';
import { smtpTarget } from '@logbird/email/send';
import { alertChannels, closeIncidents, isMuted, queueAlert, ruleKind, serializeIncident } from '@logbird/worker/alert-messages';
import { armsImmediately, captureSourceHealth, countBetween, isArmed } from '@logbird/worker/alert-rules';
import { webhookWatermark } from '@logbird/worker/webhook-policy';
import { type Context, Hono } from 'hono';
import { validator } from 'hono-openapi';
import type { ZodType } from 'zod';
import { clickhouse } from './clickhouse';
import { env } from './env';
import { ApiError } from './errors';
import { audit } from './ingest';
import { requireProjectAccess, requireSession } from './middlewares';
import { doc, routeDoc } from './openapi';
import { requestRateLimit } from './rate-limit';
import type { AppEnv } from './types';
import { databaseNow, lockedProject } from './webhook-routes';

const base = '/projects/:projectId/alerts';
const MINUTE_MS = 60_000;
/** Evaluation runs every minute, about 20 seconds behind. */
const DELAYED_MS = 3 * MINUTE_MS;
const OVERDUE_MS = 5 * MINUTE_MS;
const RECENT_DELIVERIES = 50;
const PENDING_CAP = 1000;
const INCIDENT_PAGE = 50;

const byUser = { select: { id: true, name: true } } as const;
const ruleInclude = { createdBy: byUser, _count: { select: { incidents: { where: { resolvedAt: null } } } } } as const;
type RuleRow = Prisma.AlertRuleGetPayload<{ include: typeof ruleInclude }>;

function ruleState(rule: RuleRow, now: Date): AlertState {
  if (!rule.enabled) return 'disabled';
  if (rule._count.incidents) return 'firing';
  if (rule.evaluationError || +now - +(rule.evaluatedThrough ?? rule.activeFrom) > DELAYED_MS) return 'evaluation_delayed';
  const armed = isArmed({ ...rule, kind: ruleKind(rule), condition: alertConditionSchema.parse(rule.condition) }, now);
  return armed ? 'ok' : 'unarmed';
}
function serializeRule(rule: RuleRow, now: Date) {
  const time = (value: Date | null) => value?.toISOString() ?? null;
  const fields = Object.fromEntries(Object.keys(alertConditionSchema.shape).map((field) => [field, null]));
  return alertRuleSchema.parse({
    ...rule,
    ...fields,
    ...alertConditionSchema.parse(rule.condition),
    channels: { emails: rule.emailUserIds, webhookEndpointIds: rule.webhookEndpointIds },
    mutedUntil: time(rule.mutedUntil),
    state: ruleState(rule, now),
    firingGroups: rule._count.incidents,
    lastEvaluatedAt: time(rule.lastEvaluatedAt),
    evaluatedThrough: time(rule.evaluatedThrough),
    createdAt: time(rule.createdAt),
    updatedAt: time(rule.updatedAt),
  });
}

const invalid = (part: string) => (result: { success: boolean; error?: unknown }) => {
  if (!result.success) throw new ApiError(422, 'validation_error', `Invalid ${part}.`, result.error);
};
const json = <T extends ZodType>(schema: T) => validator('json', schema, invalid('request body'));
const query = <T extends ZodType>(schema: T) => validator('query', schema, invalid('query parameters'));
const busy = { code: 'alert_mutation_busy', message: 'The project is busy. Retry shortly.' };

async function findRule(c: Context<AppEnv>, tx: Prisma.TransactionClient = prisma) {
  const rule = await tx.alertRule.findFirst({ where: { id: c.req.param('ruleId'), projectId: c.get('project').id }, include: ruleInclude });
  if (!rule) throw new ApiError(404, 'not_found', 'Alert rule not found.');
  return rule;
}
/** Evaluation commits by comparing the rule's version, so it waits for this lock and then finds that the rule changed. */
async function lockRule(c: Context<AppEnv>, tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT id FROM "AlertRule" WHERE id = ${c.req.param('ruleId')} AND "projectId" = ${c.get('project').id} FOR UPDATE`;
  return findRule(c, tx);
}

/** Refuse a channel that could never work or that would tell one tenant about the others. */
async function checkChannels(c: Context<AppEnv>, tx: Prisma.TransactionClient, emails: string[], endpointIds: string[]) {
  const { id: projectId, organizationId } = c.get('project');
  const endpoints = endpointIds.length ? await tx.webhookEndpoint.findMany({ where: { projectId, id: { in: endpointIds } } }) : [];
  if (endpoints.length < new Set(endpointIds).size)
    throw new ApiError(400, 'alert_channel_invalid', 'A webhook endpoint does not exist in this project.');
  if (endpoints.some((endpoint) => storedWebhookScope(endpoint) !== null))
    throw new ApiError(400, 'alert_channel_scoped', 'A webhook restricted to a tenant or target cannot receive project-wide alerts.');
  const members = emails.length ? await tx.member.findMany({ where: { organizationId, userId: { in: emails } }, select: { userId: true } }) : [];
  if (new Set(members.map(({ userId }) => userId)).size < new Set(emails).size)
    throw new ApiError(400, 'alert_recipient_invalid', 'An email recipient is not a member of this workspace.');
}

function record(
  c: Context<AppEnv>,
  tx: Prisma.TransactionClient,
  action: string,
  rule: AlertRule,
  fields?: string[],
  metadata?: Prisma.InputJsonObject,
) {
  const { id, name, organizationId } = c.get('project');
  return audit(
    c,
    action,
    { type: 'alert_rule', id: rule.id, name: rule.name },
    fields?.map((field) => ({ field })),
    {
      organizationId,
      targets: [
        { type: 'alert_rule', id: rule.id, name: rule.name },
        { type: 'project', id, name },
      ],
      metadata: { alert: { kind: rule.kind, ...metadata } },
    },
    tx,
  );
}

const unique = (values: string[]) => [...new Set(values)];
/** A rule starts over when it is created, enabled, or its condition changes. */
const startingState = (rule: Pick<AlertRule, 'kind'>, condition: AlertCondition, now: Date) => ({
  activeFrom: now,
  armedAt: armsImmediately(ruleKind(rule), condition) ? now : null,
  evaluatedThrough: null,
  lastEvaluatedAt: null,
  lastMatchAt: null,
  evaluationError: null,
});

/** `recent`: the statuses of messages that were tried, newest first. */
function deliveryHealth(recent: string[], pending: number, overdueSince: Date | null, lastSucceededAt: Date | null, now: Date) {
  const latest = recent.find((status) => status !== 'skipped');
  return {
    status:
      overdueSince && +now - +overdueSince > OVERDUE_MS
        ? ('delayed' as const)
        : !latest
          ? ('unknown' as const)
          : latest === 'succeeded' || latest === 'sent'
            ? ('ok' as const)
            : ('failing' as const),
    pending,
    overdueSince: overdueSince?.toISOString() ?? null,
    lastSucceededAt: lastSucceededAt?.toISOString() ?? null,
  };
}

async function webhookHealth(endpoint: WebhookEndpoint, now: Date) {
  const where = { endpointId: endpoint.id, status: 'pending' };
  const [recent, pending, due, succeeded] = await Promise.all([
    prisma.webhookDelivery.findMany({
      where: { endpointId: endpoint.id },
      orderBy: { id: 'desc' },
      take: RECENT_DELIVERIES,
      select: { status: true, attemptNumber: true, leaseUntil: true },
    }),
    prisma.webhookDelivery.count({ where, take: PENDING_CAP }),
    prisma.webhookDelivery.findFirst({
      where: { ...where, nextAttemptAt: { lt: now } },
      orderBy: { nextAttemptAt: 'asc' },
      select: { nextAttemptAt: true },
    }),
    prisma.webhookDelivery.findFirst({
      where: { endpointId: endpoint.id, status: 'succeeded' },
      orderBy: { id: 'desc' },
      select: { attempts: { orderBy: { number: 'desc' }, take: 1, select: { startedAt: true } } },
    }),
  ]);
  const health = deliveryHealth(
    // A leased row is being sent right now: its attempt has no result yet.
    recent.filter(({ attemptNumber, leaseUntil }) => attemptNumber > 0 && !(leaseUntil && leaseUntil > now)).map(({ status }) => status),
    pending,
    due?.nextAttemptAt ?? null,
    succeeded?.attempts[0]?.startedAt ?? null,
    now,
  );
  const held = endpoint.filterReviewRequired || endpoint.scopeReviewRequired || endpoint.cursorReviewRequired;
  const status = !endpoint.enabled ? 'disabled' : held ? 'held' : health.status;
  return { endpointId: endpoint.id, description: endpoint.description, ...health, status };
}

async function emailHealth(projectId: string, now: Date) {
  const pendingWhere = { projectId, status: 'pending' };
  const [recent, pending, due, sent] = await Promise.all([
    prisma.alertEmail.findMany({ where: { projectId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: RECENT_DELIVERIES }),
    prisma.alertEmail.count({ where: pendingWhere, take: PENDING_CAP }),
    prisma.alertEmail.findFirst({ where: { ...pendingWhere, nextAttemptAt: { lt: now } }, orderBy: { nextAttemptAt: 'asc' } }),
    prisma.alertEmail.findFirst({ where: { projectId, status: 'sent' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
  ]);
  const health = deliveryHealth(
    recent.filter(({ attempts }) => attempts > 0).map(({ status }) => status),
    pending,
    due?.nextAttemptAt ?? null,
    sent?.sentAt ?? null,
    now,
  );
  return smtpTarget().host ? health : { ...health, status: 'disabled' as const };
}

const incidentInclude = { rule: true, acknowledgedBy: byUser } as const;
type IncidentRow = Prisma.AlertIncidentGetPayload<{ include: typeof incidentInclude }>;
const serializeIncidents = (rows: IncidentRow[]) => rows.map((row) => serializeIncident(row.rule, row));

async function overview(projectId: string): Promise<AlertOverview> {
  const now = await databaseNow();
  const open = { rule: { projectId }, resolvedAt: null };
  const [rules, openCount, unacknowledged, latest, reports, endpoints, email] = await Promise.all([
    prisma.alertRule.findMany({ where: { projectId }, include: ruleInclude }),
    prisma.alertIncident.count({ where: open }),
    prisma.alertIncident.count({ where: { ...open, acknowledgedAt: null } }),
    prisma.alertIncident.findMany({ where: open, orderBy: [{ openedAt: 'desc' }, { id: 'desc' }], take: 20, include: incidentInclude }),
    prisma.captureHealthReport.findMany({ where: { projectId } }),
    prisma.webhookEndpoint.findMany({ where: { projectId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    emailHealth(projectId, now),
  ]);
  const states = rules.map((rule) => ruleState(rule, now));
  const reported = new Map(reports.map((report) => [report.source, report]));
  // The strictest rule decides when a report counts as old.
  const stale = new Map<string, number>(reports.map(({ source }) => [source, DEFAULT_CAPTURE_STALE_MINUTES]));
  const expected = new Map<string, number>();
  for (const rule of rules) {
    const { captureSource, staleMinutes = DEFAULT_CAPTURE_STALE_MINUTES } = alertConditionSchema.parse(rule.condition);
    if (rule.enabled && captureSource) expected.set(captureSource, Math.min(staleMinutes, expected.get(captureSource) ?? staleMinutes));
  }
  for (const [source, minutes] of expected) stale.set(source, minutes);
  return alertOverviewSchema.parse({
    checkedAt: now.toISOString(),
    rules: {
      total: rules.length,
      ...Object.fromEntries(alertStateSchema.options.map((state) => [state, states.filter((other) => other === state).length])),
      muted: rules.filter((rule) => isMuted(rule, now)).length,
      channelErrors: rules.filter(({ enabled, channelError }) => enabled && channelError).length,
    },
    incidents: { open: openCount, unacknowledged, latest: serializeIncidents(latest) },
    capture: [...stale]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([source, minutes]) => captureSourceHealth(source, reported.get(source), now, minutes)),
    delivery: { webhooks: await Promise.all(endpoints.map((endpoint) => webhookHealth(endpoint, now))), email },
  });
}

export const alertRoutes = new Hono<AppEnv>()
  .use('*', requireSession)
  .use(base, requireProjectAccess)
  .use(`${base}/*`, requireProjectAccess)
  .get(base, doc('List alert rules', alertRuleListSchema), async (c) => {
    const now = await databaseNow();
    const rules = await prisma.alertRule.findMany({
      where: { projectId: c.get('project').id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: ruleInclude,
    });
    return c.json({ data: rules.map((rule) => serializeRule(rule, now)) });
  })
  .post(base, doc('Create alert rule', alertRuleSchema, 201), json(createAlertRuleSchema), async (c) => {
    const input = c.req.valid('json');
    compileAlertQuery(input.q);
    const condition = alertCondition(input.kind, input);
    const { rule, now } = await lockedProject(
      c,
      async (tx) => {
        const projectId = c.get('project').id;
        if ((await tx.alertRule.count({ where: { projectId } })) >= env.ALERT_RULES_PER_PROJECT)
          throw new ApiError(400, 'alert_limit_reached', `A project may have at most ${env.ALERT_RULES_PER_PROJECT} alert rules.`);
        const emailUserIds = unique(input.channels.emails);
        const webhookEndpointIds = unique(input.channels.webhookEndpointIds);
        await checkChannels(c, tx, emailUserIds, webhookEndpointIds);
        const now = await databaseNow(tx);
        const rule = await tx.alertRule.create({
          data: {
            projectId,
            name: input.name,
            description: input.description,
            kind: input.kind,
            q: input.q,
            condition,
            cooldownMinutes: input.cooldownMinutes,
            emailUserIds,
            webhookEndpointIds,
            enabled: input.enabled,
            createdById: c.get('user').id,
            createdAt: now,
            updatedAt: now,
            ...startingState(input, condition, now),
          },
          include: ruleInclude,
        });
        await record(c, tx, 'alert_rule.created', rule);
        return { rule, now };
      },
      busy,
    );
    return c.json(serializeRule(rule, now), 201);
  })
  .get(`${base}/overview`, doc('Alerts overview', alertOverviewSchema), async (c) => c.json(await overview(c.get('project').id)))
  .get(`${base}/preview`, doc('Preview an alert condition', alertPreviewSchema), query(alertPreviewQuerySchema), async (c) => {
    const { kind, q, windowMinutes, baselineMinutes, groupBy } = c.req.valid('query');
    const projectId = c.get('project').id;
    const to = new Date(+webhookWatermark(await databaseNow(), null) + 1);
    const answer = (value: number | null, expected: number | null = null, groups: { key: string; count: number }[] = []) =>
      c.json(alertPreviewSchema.parse({ value, expected, groups, evaluatedThrough: to.toISOString() }));
    const lookback = kind === 'silence' ? 1440 : kind === 'spike' ? windowMinutes + baselineMinutes : windowMinutes;
    const [minutes = []] = await alertMinutes(clickhouse, projectId, [{ q, from: new Date(+to - lookback * MINUTE_MS) }], to);
    if (kind === 'silence') {
      const newest = minutes.reduce((latest, { lastReceivedAt }) => Math.max(latest, +lastReceivedAt), 0);
      return answer(newest ? Math.floor((+to - newest) / MINUTE_MS) : null);
    }
    const value = countBetween(minutes, 0, windowMinutes);
    if (kind === 'spike') return answer(value, (countBetween(minutes, windowMinutes, lookback) / baselineMinutes) * windowMinutes);
    if (!groupBy) return answer(value);
    return answer(value, null, await alertGroups(clickhouse, projectId, { q, groupBy, windowMinutes, value: 0, sinceMinutes: 1, keep: [] }, to));
  })
  .get(`${base}/:ruleId`, doc('Get alert rule', alertRuleSchema), async (c) => c.json(serializeRule(await findRule(c), await databaseNow())))
  .patch(`${base}/:ruleId`, doc('Update alert rule', alertRuleSchema), json(updateAlertRuleSchema), async (c) => {
    const input = c.req.valid('json');
    const { rule, now } = await lockedProject(
      c,
      async (tx) => {
        const before = await lockRule(c, tx);
        const now = await databaseNow(tx);
        const kind = ruleKind(before);
        const stored = alertConditionSchema.parse(before.condition);
        const { muted, mutedUntil, ...settings } = input;
        const channels = settings.channels ?? { emails: before.emailUserIds, webhookEndpointIds: before.webhookEndpointIds };
        const merged = createAlertRuleSchema.safeParse({
          ...stored,
          name: before.name,
          description: before.description,
          q: before.q,
          cooldownMinutes: before.cooldownMinutes,
          enabled: before.enabled,
          ...settings,
          channels,
          kind,
        });
        if (!merged.success) throw new ApiError(422, 'validation_error', 'Invalid alert rule.', merged.error.issues);
        const next = merged.data;
        const condition = alertCondition(kind, next);
        const after = {
          name: next.name,
          description: next.description ?? null,
          q: next.q,
          condition,
          cooldownMinutes: next.cooldownMinutes,
          emailUserIds: unique(channels.emails),
          webhookEndpointIds: unique(channels.webhookEndpointIds),
          enabled: next.enabled,
        };
        if (after.q !== before.q) compileAlertQuery(after.q);
        // A channel that broke after it was saved must not block other edits.
        await checkChannels(
          c,
          tx,
          after.emailUserIds.filter((id) => !before.emailUserIds.includes(id)),
          after.webhookEndpointIds.filter((id) => !before.webhookEndpointIds.includes(id)),
        );
        const old = { ...before, condition: stored };
        const fields = (Object.keys(after) as (keyof typeof after)[]).filter((field) => !isDeepStrictEqual(after[field], old[field]));
        const mute = { muted: muted ?? before.muted, mutedUntil: mutedUntil === undefined ? before.mutedUntil : mutedUntil && new Date(mutedUntil) };
        const muteChanged = mute.muted !== before.muted || +(mute.mutedUntil || 0) !== +(before.mutedUntil ?? 0);
        if (!fields.length && !muteChanged) return { rule: before, now };
        const conditionChanged = fields.includes('q') || fields.includes('condition');
        const disabled = before.enabled && !after.enabled;
        if (disabled || conditionChanged) await closeIncidents(tx, before, c.get('project'), disabled ? 'rule_disabled' : 'rule_changed', now);
        const rule = await tx.alertRule.update({
          where: { id: before.id },
          data: {
            ...after,
            ...mute,
            mutedUntil: mute.mutedUntil || null,
            updatedAt: now,
            version: { increment: 1 },
            ...((conditionChanged || (after.enabled && !before.enabled)) && startingState(before, condition, now)),
            // The next evaluation looks at the new channels, and reports a problem with them once.
            ...((fields.includes('emailUserIds') || fields.includes('webhookEndpointIds')) && { channelError: null }),
          },
          include: ruleInclude,
        });
        if (fields.length) await record(c, tx, 'alert_rule.updated', rule, fields);
        if (muteChanged) await record(c, tx, isMuted(rule, now) ? 'alert_rule.muted' : 'alert_rule.unmuted', rule);
        return { rule, now };
      },
      busy,
    );
    return c.json(serializeRule(rule, now));
  })
  .delete(`${base}/:ruleId`, routeDoc('Delete alert rule', { responses: { 204: { description: 'Deleted' } } }), async (c) => {
    await lockedProject(
      c,
      async (tx) => {
        const rule = await lockRule(c, tx);
        // Its incidents and messages cascade.
        await tx.$executeRaw`SET LOCAL statement_timeout = '20s'`;
        await tx.alertRule.delete({ where: { id: rule.id } });
        await record(c, tx, 'alert_rule.deleted', rule);
      },
      busy,
    );
    return c.body(null, 204);
  })
  .get(`${base}/:ruleId/incidents`, doc('List alert incidents', alertIncidentListSchema), query(alertIncidentQuerySchema), async (c) => {
    const rule = await findRule(c);
    const { status, cursor } = c.req.valid('query');
    const rows = await prisma.alertIncident.findMany({
      where: { ruleId: rule.id, resolvedAt: status === 'open' ? null : status === 'resolved' ? { not: null } : undefined },
      orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
      ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      take: INCIDENT_PAGE + 1,
      include: incidentInclude,
    });
    const page = rows.slice(0, INCIDENT_PAGE);
    return c.json(
      alertIncidentListSchema.parse({ data: serializeIncidents(page), nextCursor: rows.length > INCIDENT_PAGE ? (page.at(-1)?.id ?? null) : null }),
    );
  })
  .post(
    `${base}/:ruleId/acknowledge`,
    doc('Acknowledge alert incidents', acknowledgeAlertResponseSchema),
    json(acknowledgeAlertSchema),
    async (c) => {
      const { incidentIds, note } = c.req.valid('json');
      const rows = await prisma.$transaction(async (tx) => {
        const rule = await findRule(c, tx);
        const ids = incidentIds
          ? unique(incidentIds)
          : (await tx.alertIncident.findMany({ where: { ruleId: rule.id, resolvedAt: null }, select: { id: true } })).map(({ id }) => id);
        const where = { ruleId: rule.id, id: { in: ids } };
        const acknowledged = await tx.alertIncident.updateManyAndReturn({
          where: { ...where, acknowledgedAt: null },
          data: { acknowledgedAt: await databaseNow(tx), acknowledgedById: c.get('user').id, acknowledgeNote: note },
          select: { id: true },
        });
        const incidents = await tx.alertIncident.findMany({ where, orderBy: [{ openedAt: 'desc' }, { id: 'desc' }], include: incidentInclude });
        if (incidents.length < ids.length) throw new ApiError(404, 'not_found', 'Alert incident not found.');
        if (acknowledged.length)
          await record(c, tx, 'alert.acknowledged', rule, undefined, {
            incidents: acknowledged.length,
            incidentIds: acknowledged.slice(0, 20).map(({ id }) => id),
          });
        return incidents;
      });
      return c.json({ data: serializeIncidents(rows) });
    },
  )
  .post(
    `${base}/:ruleId/test`,
    requestRateLimit('alert-test', 10),
    doc('Send a test alert to the channels of a rule', alertTestResponseSchema, 202),
    async (c) => {
      const result = await lockedProject(
        c,
        async (tx) => {
          const rule = await findRule(c, tx);
          const project = c.get('project');
          const channels = await alertChannels(tx, rule, project.organizationId);
          const sent = await queueAlert(tx, { rule, project, type: 'logbird.alert.test', incidents: [], now: await databaseNow(tx) }, channels);
          if (sent.status === 'rate_limited')
            throw new ApiError(429, 'alert_rate_limited', 'This project reached its hourly limit of alert emails.', undefined, 3600);
          if (sent.status === 'no_channel')
            throw new ApiError(409, 'alert_no_channel', 'This rule has no channel that can receive alerts.', { channelError: channels.error });
          await record(c, tx, 'alert_rule.test_queued', rule);
          return { notificationId: sent.id, emails: sent.emails, webhooks: sent.webhooks, channelError: channels.error };
        },
        busy,
      );
      return c.json(alertTestResponseSchema.parse(result), 202);
    },
  );
