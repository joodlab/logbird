import { randomUUID } from 'node:crypto';
import {
  type AlertChannelError,
  type AlertIncident,
  type AlertRuleKind,
  type AlertWebhookBody,
  alertConditionSchema,
  alertIncidentSchema,
  alertRuleKindSchema,
  MAX_ALERT_MESSAGE_INCIDENTS,
  quoteQueryValue,
  storedWebhookScope,
} from '@logbird/contracts';
import {
  type AlertIncident as AlertIncidentRow,
  type AlertRule,
  hasAdminRole,
  type Prisma,
  prisma,
  storeAuditEvent,
  workspaceAdminRoles,
} from '@logbird/database';
import { WEBHOOK_LOG_RETENTION_MS } from '@logbird/database/webhooks';
import { type AlertMessage, sendAlert, smtpTarget } from '@logbird/email/send';
import { env } from './env';
import { webhookDatabaseTime } from './webhook-clock';
import { RETRY_WINDOW_MS, webhookRetryDelay } from './webhook-policy';

const HOUR_MS = 3_600_000;
const EMAIL_LEASE_MS = 120_000;
const EMAIL_BATCH = 20;
const HISTORY_MS = 90 * 24 * HOUR_MS;

export type AlertProject = { id: string; name: string; organizationId: string };
type IncidentRow = AlertIncidentRow & { acknowledgedBy?: { id: string; name: string } | null };
const GROUP_FIELD = { actor: 'actor', tenant: 'tenant', ip: 'ip', source: 'source', target: 'record' } as const;

/** The console page that shows the events behind an incident, in the time they occurred. */
function evidenceUrl(rule: AlertRule, incident: AlertIncidentRow) {
  const url = new URL(`/p/${encodeURIComponent(rule.projectId)}`, smtpTarget().appUrl);
  if (rule.kind === 'capture_health') return url.href;
  const { groupBy } = alertConditionSchema.parse(rule.condition);
  const group = groupBy && incident.groupKey ? `${GROUP_FIELD[groupBy]}:${quoteQueryValue(incident.groupKey)}` : '';
  const q = group && rule.q ? `(${rule.q}) ${group}` : group || rule.q;
  url.pathname += '/events';
  if (q) url.searchParams.set('q', routerText(q));
  url.searchParams.set('range', `${incident.evidenceFrom.toISOString()}..${incident.evidenceTo.toISOString()}`);
  return url.href;
}
/** The console's router reads a search value as JSON when it can, so text such as `"timeout"` has to arrive as JSON. */
function routerText(value: string) {
  try {
    JSON.parse(value);
    return JSON.stringify(value);
  } catch {
    return value;
  }
}

export function serializeIncident(rule: AlertRule, incident: IncidentRow): AlertIncident {
  const time = (value: Date | null) => value?.toISOString() ?? null;
  return alertIncidentSchema.parse({
    ...incident,
    rule,
    openedAt: time(incident.openedAt),
    resolvedAt: time(incident.resolvedAt),
    acknowledgedAt: time(incident.acknowledgedAt),
    acknowledgedBy: incident.acknowledgedBy ?? null,
    notifiedAt: time(incident.notifiedAt),
    evidenceUrl: evidenceUrl(rule, incident),
  });
}

/** Where a rule's messages can go right now. A channel that cannot be used is left out and named. */
export async function alertChannels(tx: Prisma.TransactionClient, rule: AlertRule, organizationId: string) {
  const endpoints = rule.webhookEndpointIds.length
    ? await tx.webhookEndpoint.findMany({ where: { projectId: rule.projectId, id: { in: rule.webhookEndpointIds } }, orderBy: { id: 'asc' } })
    : [];
  const members = rule.emailUserIds.length
    ? await tx.member.findMany({ where: { organizationId, userId: { in: rule.emailUserIds } }, select: { userId: true } })
    : [];
  const errors: AlertChannelError[] = [];
  if (new Set(rule.webhookEndpointIds).size > endpoints.length) errors.push('webhook_missing');
  const usable = endpoints.filter((endpoint) => {
    // Any stored scope, a broken one included, marks an endpoint that must not see the whole project.
    const error =
      storedWebhookScope(endpoint) !== null
        ? 'webhook_scoped'
        : !endpoint.enabled
          ? 'webhook_disabled'
          : endpoint.filterReviewRequired || endpoint.scopeReviewRequired
            ? 'webhook_held'
            : null;
    if (error) errors.push(error);
    return !error;
  });
  const userIds = [...new Set(members.map(({ userId }) => userId))];
  if (rule.emailUserIds.length && !userIds.length) errors.push('no_eligible_recipients');
  return { endpointIds: usable.map(({ id }) => id), userIds, error: errors[0] ?? null };
}
export type AlertChannelTargets = Awaited<ReturnType<typeof alertChannels>>;

async function createMessage(
  tx: Prisma.TransactionClient,
  input: { rule: AlertRule; project: AlertProject; type: AlertMessage['type']; incidents: IncidentRow[]; now: Date },
  { userIds, endpointIds }: Pick<AlertChannelTargets, 'userIds' | 'endpointIds'>,
) {
  const { rule, project, type, incidents, now } = input;
  const id = randomUUID();
  const body: AlertMessage = {
    type,
    id,
    createdAt: now.toISOString(),
    project: { id: project.id, name: project.name },
    rule: {
      id: rule.id,
      name: rule.name,
      kind: alertRuleKindSchema.parse(rule.kind),
      q: rule.q,
      condition: alertConditionSchema.parse(rule.condition),
    },
    incidents: incidents.slice(0, MAX_ALERT_MESSAGE_INCIDENTS).map((incident) => {
      const view = serializeIncident(rule, incident);
      return {
        id: view.id,
        groupKey: view.groupKey,
        openedAt: view.openedAt,
        resolvedAt: view.resolvedAt,
        resolvedReason: view.resolvedReason,
        openValue: view.openValue,
        peakValue: view.peakValue,
        lastValue: view.lastValue,
        captureProblem: view.captureProblem,
        sampleEventIds: view.sampleEventIds,
        evidenceUrl: view.evidenceUrl,
      };
    }),
    moreIncidents: Math.max(0, incidents.length - MAX_ALERT_MESSAGE_INCIDENTS),
  };
  await tx.alertNotification.create({ data: { id, ruleId: rule.id, type, body, createdAt: now } });
  if (userIds.length)
    await tx.alertEmail.createMany({
      data: userIds.map((userId) => ({ notificationId: id, userId, projectId: project.id, createdAt: now, nextAttemptAt: now })),
    });
  // Webhooks use the normal delivery path: its signing, address checks, retries, log and automatic disable.
  if (endpointIds.length)
    await tx.webhookDelivery.createMany({
      data: endpointIds.map((endpointId) => ({
        endpointId,
        eventId: id,
        webhookId: id,
        alertNotificationId: id,
        createdAt: now,
        nextAttemptAt: now,
        expiresAt: new Date(+now + WEBHOOK_LOG_RETENTION_MS),
      })),
    });
  return id;
}

/**
 * Queue one message to a rule's channels, in the transaction that records what it reports. Emails stop at the project's
 * hourly limit, with one notice about it.
 */
export async function queueAlert(
  tx: Prisma.TransactionClient,
  input: { rule: AlertRule; project: AlertProject; type: AlertWebhookBody['type']; incidents: IncidentRow[]; now: Date },
  channels: AlertChannelTargets,
) {
  const { rule, project, now } = input;
  const since = new Date(+now - HOUR_MS);
  const sent = channels.userIds.length ? await tx.alertEmail.count({ where: { projectId: project.id, createdAt: { gt: since } } }) : 0;
  const limited = sent + channels.userIds.length > env.ALERT_EMAILS_PER_HOUR;
  const targets = { endpointIds: channels.endpointIds, userIds: limited ? [] : channels.userIds };
  if (limited) {
    const type = 'logbird.alert.rate_limited';
    const told = await tx.alertNotification.findFirst({
      where: { type, createdAt: { gt: since }, rule: { projectId: project.id } },
      select: { id: true },
    });
    if (!told) await createMessage(tx, { rule, project, type, incidents: [], now }, { userIds: channels.userIds, endpointIds: [] });
  }
  if (!targets.endpointIds.length && !targets.userIds.length)
    return { status: limited ? ('rate_limited' as const) : ('no_channel' as const), emails: 0, webhooks: 0 };
  const id = await createMessage(tx, input, targets);
  return { status: 'queued' as const, id, emails: targets.userIds.length, webhooks: targets.endpointIds.length };
}

/** Tell the workspace's owners and admins that a rule lost a channel. */
export async function queueChannelError(tx: Prisma.TransactionClient, rule: AlertRule, project: AlertProject, now: Date) {
  const members = await tx.member.findMany({
    where: { organizationId: project.organizationId, OR: workspaceAdminRoles.map((role) => ({ role: { contains: role } })) },
    select: { userId: true, role: true },
  });
  const userIds = [...new Set(members.filter(({ role }) => hasAdminRole(role)).map(({ userId }) => userId))];
  if (userIds.length)
    await createMessage(tx, { rule, project, type: 'logbird.alert.channel_error', incidents: [], now }, { userIds, endpointIds: [] });
}

export function auditAlert(
  tx: Prisma.TransactionClient,
  action: 'alert.fired' | 'alert.resolved',
  rule: AlertRule,
  project: AlertProject,
  incidents: readonly { id: string }[],
  now: Date,
  reason?: string,
) {
  return storeAuditEvent(
    `ws:${project.organizationId}`,
    {
      action,
      occurredAt: now.toISOString(),
      actor: { type: 'system', id: 'logbird-worker', name: 'Logbird worker' },
      targets: [
        { type: 'alert_rule', id: rule.id, name: rule.name },
        { type: 'project', id: project.id, name: project.name },
      ],
      metadata: {
        alert: { kind: rule.kind, incidents: incidents.length, incidentIds: incidents.slice(0, 20).map(({ id }) => id), ...(reason && { reason }) },
      },
    },
    tx,
  );
}

/** Close a rule's open incidents because the rule itself changed. Whoever was told that one fired is told it closed. */
export async function closeIncidents(
  tx: Prisma.TransactionClient,
  rule: AlertRule,
  project: AlertProject,
  resolvedReason: 'rule_changed' | 'rule_disabled',
  now: Date,
) {
  const open = await tx.alertIncident.findMany({ where: { ruleId: rule.id, resolvedAt: null }, orderBy: { id: 'asc' } });
  if (!open.length) return;
  const closed = { resolvedAt: now, resolvedReason, openKey: null };
  await tx.alertIncident.updateMany({ where: { id: { in: open.map(({ id }) => id) } }, data: closed });
  await auditAlert(tx, 'alert.resolved', rule, project, open, now, resolvedReason);
  const notified = open.filter(({ notifiedAt }) => notifiedAt).map((incident) => ({ ...incident, ...closed }));
  if (notified.length && !isMuted(rule, now))
    await queueAlert(
      tx,
      { rule, project, type: 'logbird.alert.resolved', incidents: notified, now },
      await alertChannels(tx, rule, project.organizationId),
    );
}

export const isMuted = (rule: Pick<AlertRule, 'muted' | 'mutedUntil'>, now: Date) => rule.muted || (!!rule.mutedUntil && rule.mutedUntil > now);
export const ruleKind = (rule: Pick<AlertRule, 'kind'>): AlertRuleKind => alertRuleKindSchema.parse(rule.kind);

/**
 * Send due alert emails. Each is claimed before SMTP, so a worker that dies while sending repeats it at most after the
 * lease, under the same Message-ID. After 24 hours an unsent alert is out of date and fails.
 */
export async function sendAlertEmails(projectId?: string) {
  if (!smtpTarget().host) return;
  const now = await webhookDatabaseTime();
  const due = await prisma.alertEmail.findMany({
    where: { status: 'pending', nextAttemptAt: { lte: now }, projectId },
    include: { notification: { select: { body: true, type: true, rule: { select: { project: { select: { organizationId: true } } } } } } },
    orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
    take: EMAIL_BATCH,
  });
  await Promise.all(
    due.map(async (email) => {
      const attempts = email.attempts + 1;
      const claimed = await prisma.alertEmail.updateMany({
        where: { id: email.id, status: 'pending', attempts: email.attempts, nextAttemptAt: email.nextAttemptAt },
        data: { attempts, nextAttemptAt: new Date(+now + EMAIL_LEASE_MS) },
      });
      if (!claimed.count) return;
      const settle = (data: Prisma.AlertEmailUpdateManyMutationInput) =>
        prisma.alertEmail.updateMany({ where: { id: email.id, status: 'pending', attempts }, data });
      if (+now - +email.createdAt >= RETRY_WINDOW_MS) return settle({ status: 'failed' });
      try {
        const member = await prisma.member.findFirst({
          where: { organizationId: email.notification.rule.project.organizationId, userId: email.userId },
          select: { role: true, user: { select: { email: true } } },
        });
        if (!member || (email.notification.type === 'logbird.alert.channel_error' && !hasAdminRole(member.role)))
          return settle({ status: 'skipped' });
        await sendAlert({ email: member.user.email, message: email.notification.body as unknown as AlertMessage }, email.id);
      } catch {
        console.error(JSON.stringify({ level: 'error', event: 'alert.email_failed', emailId: email.id, attempts }));
        return settle({ nextAttemptAt: new Date(+now + webhookRetryDelay(attempts)) });
      }
      // Outside the try: when only this write fails, the lease repeats the email later instead of an early retry.
      await settle({ status: 'sent', sentAt: await webhookDatabaseTime() });
    }),
  );
}

/** Resolved incidents and messages are kept for 90 days. Open incidents stay. */
export async function pruneAlerts(projectId?: string) {
  const before = new Date(+(await webhookDatabaseTime()) - HISTORY_MS);
  const rule = projectId ? { projectId } : undefined;
  await prisma.alertIncident.deleteMany({ where: { resolvedAt: { lt: before }, rule }, limit: 5000 });
  await prisma.alertNotification.deleteMany({ where: { createdAt: { lt: before }, rule }, limit: 5000 });
}
