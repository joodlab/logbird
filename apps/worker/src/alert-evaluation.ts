import { createHash } from 'node:crypto';
import {
  ALERT_MINUTE_MS,
  type AlertMinute,
  alertEvidence,
  alertGroups,
  alertMinutes,
  type ClickHouseClient,
  compileAlertQuery,
  hasArrivalsBefore,
  QueryError,
} from '@logbird/clickhouse';
import { alertConditionSchema, MAX_ALERT_GROUPS } from '@logbird/contracts';
import { type AlertIncident, type AlertRule, type Prisma, prisma, SERVER_HEARTBEAT_CAPABILITY, serversSupport } from '@logbird/database';
import { type AlertProject, alertChannels, auditAlert, isMuted, queueAlert, queueChannelError, ruleKind } from './alert-messages';
import { type Breach, captureSourceHealth, type Decision, decide, missedMinutes, nextIncident, type RuleState } from './alert-rules';
import { captureScanBounds, permanentFilterError } from './webhook-discovery';

const DAY_MS = 24 * 3_600_000;
const FILTERS_PER_QUERY = 20;
const PROJECTS_AT_ONCE = 4;
/** Beyond this, an accepted event may still be on its way, so nothing can be concluded from its absence. */
const LAG_MS = 2 * ALERT_MINUTE_MS;
/** After a gap this long Logbird itself may have been down. Rules about absence then watch a full window again. */
const OUTAGE_MS = 5 * ALERT_MINUTE_MS;

type ProjectRow = AlertProject & { createdAt: Date };
/** One rule, and what this evaluation reads for it. */
type Job = { rule: AlertRule; state: RuleState; to: Date; from: Date; current: boolean };

function evaluationError(error: unknown) {
  if (error instanceof QueryError) return error.details.reason === 'limit' ? 'query_limit' : 'query_invalid';
  return permanentFilterError(error) ? 'query_invalid' : 'store_unavailable';
}

/** The absence of something decides these, so they mean nothing while no API server could have accepted it. */
const readsAbsence = ({ kind, condition }: RuleState) =>
  kind === 'silence' || kind === 'capture_health' || (kind === 'threshold' && condition.comparator === '<');

function readFrom({ kind, condition, evaluatedThrough, activeFrom }: RuleState, to: Date) {
  const missed = missedMinutes(evaluatedThrough, to);
  if (kind === 'match') return evaluatedThrough ?? activeFrom;
  // The first evaluation looks back for the last match.
  if (kind === 'silence') return evaluatedThrough ?? new Date(+to - DAY_MS);
  return new Date(+to - ((condition.windowMinutes ?? 0) + (kind === 'spike' ? (condition.baselineMinutes ?? 0) : 0) + missed) * ALERT_MINUTE_MS);
}

function openKey(ruleId: string, groupKey: string | null) {
  return `${ruleId}:${groupKey === null ? '' : createHash('sha256').update(groupKey).digest('hex')}`;
}

async function recordFailure({ rule }: Job, error: string) {
  await prisma.alertRule.updateMany({ where: { id: rule.id, version: rule.version }, data: { evaluationError: error } });
  console.warn(JSON.stringify({ level: 'warn', event: 'alert.evaluation_failed', ruleId: rule.id, reason: error }));
}

/** Read the minutes of all ungrouped rules together. A rule that cannot be read does not take the others down with it. */
async function readMinutes(ch: ClickHouseClient, projectId: string, jobs: Job[]) {
  const minutes = new Map<Job, AlertMinute[]>();
  const readTogether = async (batch: Job[], to: Date) => {
    const results = await alertMinutes(
      ch,
      projectId,
      batch.map(({ rule, from }) => ({ q: rule.q, from })),
      to,
    );
    for (const [index, job] of batch.entries()) minutes.set(job, results[index] ?? []);
  };
  // Rules that are catching up have their own end.
  for (const end of new Set(jobs.map(({ to }) => +to))) {
    const to = new Date(end);
    const batch = jobs.filter((job) => +job.to === end);
    for (let index = 0; index < batch.length; index += FILTERS_PER_QUERY) {
      const chunk = batch.slice(index, index + FILTERS_PER_QUERY);
      try {
        await readTogether(chunk, to);
      } catch (error) {
        const reason = evaluationError(error);
        if (chunk.length === 1 || reason === 'store_unavailable') {
          for (const job of chunk) await recordFailure(job, reason);
          continue;
        }
        for (const job of chunk) {
          try {
            await readTogether([job], to);
          } catch (single) {
            await recordFailure(job, evaluationError(single));
          }
        }
      }
    }
  }
  return minutes;
}

type Evidence = Pick<AlertIncident, 'sampleEventIds' | 'evidenceFrom' | 'evidenceTo'>;

/** The events behind new or growing incidents. The alert does not depend on it: without it, the link covers the window. */
async function readEvidence(ch: ClickHouseClient, { rule, state, to, from }: Job, lastMatchAt: Date | null, breaches: Breach[]) {
  const { kind, condition } = state;
  const evidence = new Map<string | null, Evidence>();
  if (kind === 'capture_health') return evidence;
  const start =
    kind === 'match'
      ? from
      : kind === 'silence'
        ? new Date(+(lastMatchAt ?? state.activeFrom) - ALERT_MINUTE_MS) // Show the last match before the silence.
        : new Date(+to - ((condition.windowMinutes ?? 0) + missedMinutes(state.evaluatedThrough, to)) * ALERT_MINUTE_MS);
  const found = readsAbsence(state)
    ? undefined
    : await alertEvidence(
        ch,
        rule.projectId,
        { q: rule.q, groupBy: condition.groupBy, keys: breaches.flatMap(({ key }) => key ?? []) },
        { from: start, to },
      ).catch(() => {
        console.warn(JSON.stringify({ level: 'warn', event: 'alert.evidence_failed', ruleId: rule.id }));
      });
  for (const { key } of breaches) {
    const match = found?.get(key ?? '');
    evidence.set(key, { sampleEventIds: match?.eventIds ?? [], evidenceFrom: match?.from ?? start, evidenceTo: match?.to ?? to });
  }
  return evidence;
}

/** Firing messages are due for every open incident nobody was told about, unless the rule was muted when it opened. */
async function notifyFiring(
  tx: Prisma.TransactionClient,
  rule: AlertRule,
  project: AlertProject,
  now: Date,
  channels: Awaited<ReturnType<typeof alertChannels>>,
) {
  const waiting = await tx.alertIncident.findMany({
    where: { ruleId: rule.id, resolvedAt: null, notifiedAt: null, OR: [{ suppressedReason: null }, { suppressedReason: { not: 'muted' } }] },
    orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
  });
  if (!waiting.length) return;
  const suppress = (incidents: AlertIncident[], suppressedReason: string) => {
    const ids = incidents.filter((incident) => incident.suppressedReason !== suppressedReason).map(({ id }) => id);
    return ids.length ? tx.alertIncident.updateMany({ where: { id: { in: ids } }, data: { suppressedReason } }) : undefined;
  };
  if (isMuted(rule, now)) return suppress(waiting, 'muted');
  const recent = rule.cooldownMinutes
    ? await tx.alertIncident.findMany({
        where: { ruleId: rule.id, notifiedAt: { gt: new Date(+now - rule.cooldownMinutes * ALERT_MINUTE_MS) } },
        select: { groupKey: true },
      })
    : [];
  const cooling = new Set(recent.map(({ groupKey }) => groupKey));
  await suppress(
    waiting.filter(({ groupKey }) => cooling.has(groupKey)),
    'cooldown',
  );
  const due = waiting.filter(({ groupKey }) => !cooling.has(groupKey));
  if (!due.length) return;
  const { status } = await queueAlert(tx, { rule, project, type: 'logbird.alert.firing', incidents: due, now }, channels);
  if (status !== 'queued') return suppress(due, status);
  await tx.alertIncident.updateMany({ where: { id: { in: due.map(({ id }) => id) } }, data: { notifiedAt: now, suppressedReason: null } });
}

/** Commit one decision: rule state, incidents, audit events and queued messages, or nothing. */
async function commit(ch: ClickHouseClient, project: ProjectRow, job: Job, before: AlertIncident[], decision: Decision, now: Date) {
  const { rule, state, to } = job;
  const kind = state.kind;
  const known = new Map(before.map((incident) => [incident.groupKey, incident]));
  const next = before.map((incident) => ({ incident, update: nextIncident(kind, incident, decision) }));
  const opening = decision.breaches.filter(({ key }) => !known.has(key)).slice(0, Math.max(0, MAX_ALERT_GROUPS - before.length));
  const growing = next
    .filter(({ incident, update }) => !update.resolved && update.peakValue > incident.peakValue)
    .map(({ incident }) => incident.groupKey);
  const shown = [...opening, ...decision.breaches.filter(({ key }) => growing.includes(key))];
  const evidence = shown.length ? await readEvidence(ch, job, decision.lastMatchAt, shown) : new Map<string | null, Evidence>();

  await prisma.$transaction(async (tx) => {
    const channels = await alertChannels(tx, rule, project.organizationId);
    // An edit or another worker's evaluation changed the version: this decision is about an older state.
    const claimed = await tx.alertRule.updateMany({
      where: { id: rule.id, version: rule.version, enabled: true },
      data: {
        version: { increment: 1 },
        armedAt: decision.armedAt,
        lastMatchAt: decision.lastMatchAt,
        evaluatedThrough: to,
        lastEvaluatedAt: now,
        observedFrom: state.observedFrom,
        evaluationError: null,
        channelError: channels.error,
      },
    });
    if (!claimed.count) return;
    const resolved: AlertIncident[] = [];
    for (const { incident, update } of next) {
      const more = evidence.get(incident.groupKey);
      const row = await tx.alertIncident.update({
        where: { id: incident.id },
        data: {
          clearCount: update.clearCount,
          lastValue: update.lastValue,
          peakValue: update.peakValue,
          ...(update.problem && { captureProblem: update.problem }),
          ...(more && {
            evidenceFrom: new Date(Math.min(+incident.evidenceFrom, +more.evidenceFrom)),
            evidenceTo: new Date(Math.max(+incident.evidenceTo, +more.evidenceTo)),
            sampleEventIds: incident.sampleEventIds.length ? incident.sampleEventIds : more.sampleEventIds,
          }),
          ...(update.resolved && { resolvedAt: now, resolvedReason: 'recovered', openKey: null }),
        },
      });
      if (update.resolved) resolved.push(row);
    }
    if (opening.length) {
      const opened = await tx.alertIncident.createManyAndReturn({
        data: opening.map((breach) => ({
          ruleId: rule.id,
          groupKey: breach.key,
          openKey: openKey(rule.id, breach.key),
          openedAt: now,
          openValue: breach.value,
          lastValue: breach.value,
          peakValue: Math.max(breach.value, breach.peak),
          expectedValue: breach.expected ?? null,
          captureProblem: breach.problem ?? null,
          ...(evidence.get(breach.key) ?? { evidenceFrom: job.from, evidenceTo: to }),
        })),
      });
      await auditAlert(tx, 'alert.fired', rule, project, opened, now);
    }
    if (resolved.length) {
      await auditAlert(tx, 'alert.resolved', rule, project, resolved, now, 'recovered');
      const told = resolved.filter(({ notifiedAt }) => notifiedAt);
      if (told.length && !isMuted(rule, now)) await queueAlert(tx, { rule, project, type: 'logbird.alert.resolved', incidents: told, now }, channels);
    }
    await notifyFiring(tx, rule, project, now, channels);
    if (channels.error && !rule.channelError) await queueChannelError(tx, rule, project, now);
  });
}

async function evaluateRule(
  ch: ClickHouseClient,
  project: ProjectRow,
  job: Job,
  now: Date,
  read: Pick<Parameters<typeof decide>[1], 'minutes' | 'capture'>,
) {
  const { rule, state, to, current } = job;
  const { condition } = state;
  const open = await prisma.alertIncident.findMany({ where: { ruleId: rule.id, resolvedAt: null } });
  const groups =
    state.kind === 'threshold' && condition.groupBy
      ? await alertGroups(
          ch,
          project.id,
          {
            q: rule.q,
            groupBy: condition.groupBy,
            windowMinutes: condition.windowMinutes ?? 0,
            value: condition.value ?? 0,
            sinceMinutes: missedMinutes(rule.evaluatedThrough, to),
            keep: open.flatMap(({ groupKey }) => groupKey ?? []),
          },
          to,
        )
      : undefined;
  const baselineStart = new Date(+to - ((condition.windowMinutes ?? 0) + (condition.baselineMinutes ?? 0)) * ALERT_MINUTE_MS);
  const history = state.kind === 'spike' && !rule.armedAt ? await hasArrivalsBefore(ch, project.id, baselineStart) : undefined;
  const decision = decide(state, { to, current, projectCreatedAt: project.createdAt, groups, history, ...read }, open.length > 0);
  await commit(ch, project, job, open, decision, now);
}

/** `serverSeen`: an API server was accepting events. */
export async function evaluateProject(ch: ClickHouseClient, projectId: string, serverSeen: boolean) {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, name: true, organizationId: true, createdAt: true },
  });
  const bounds = await captureScanBounds(projectId);
  if (!project || !bounds) return;
  const { now, watermark } = bounds;
  const settled = new Date(+watermark + 1);
  const rules = await prisma.alertRule.findMany({ where: { projectId, enabled: true }, orderBy: { id: 'asc' } });
  const jobs: Job[] = [];
  for (const rule of rules) {
    const kind = ruleKind(rule);
    const end = kind === 'capture_health' ? now : settled;
    const gap = !!rule.lastEvaluatedAt && +now - +rule.lastEvaluatedAt > OUTAGE_MS;
    const state = { ...rule, kind, condition: alertConditionSchema.parse(rule.condition), observedFrom: gap ? end : rule.observedFrom };
    // Catch up at most one day per evaluation.
    const to = rule.evaluatedThrough ? new Date(Math.min(+end, +rule.evaluatedThrough + DAY_MS)) : end;
    const job = { rule, state, to, from: readFrom(state, to), current: +now - +to <= LAG_MS };
    if (!serverSeen && readsAbsence(state)) await recordFailure(job, 'ingest_unavailable');
    // A match rule starts with the events that arrive after it was saved. The others look at the past from the start.
    else if (+to > +(rule.evaluatedThrough ?? (kind === 'match' ? rule.activeFrom : 0))) jobs.push(job);
  }
  const readable: Job[] = [];
  for (const job of jobs) {
    try {
      compileAlertQuery(job.rule.q);
      readable.push(job);
    } catch (error) {
      await recordFailure(job, evaluationError(error));
    }
  }
  const counted = readable.filter(({ state }) => state.kind !== 'capture_health' && !state.condition.groupBy);
  const minutes = await readMinutes(ch, projectId, counted);
  const reports = readable.some(({ state }) => state.kind === 'capture_health')
    ? new Map((await prisma.captureHealthReport.findMany({ where: { projectId } })).map((report) => [report.source, report]))
    : undefined;
  for (const job of readable) {
    const { condition, kind } = job.state;
    if (counted.includes(job) && !minutes.has(job)) continue;
    const source = condition.captureSource ?? '';
    const capture = kind === 'capture_health' ? captureSourceHealth(source, reports?.get(source), now, condition.staleMinutes) : undefined;
    try {
      await evaluateRule(ch, project, job, now, { minutes: minutes.get(job), capture });
    } catch (error) {
      // Nothing was committed, so the next evaluation repeats the work.
      await recordFailure(job, evaluationError(error));
    }
  }
}

/** Evaluate every enabled rule once, up to where all accepted events are known to be stored. */
export async function evaluateAlerts(ch: ClickHouseClient, projectId?: string) {
  const projects = await prisma.alertRule.findMany({
    where: { enabled: true, projectId },
    distinct: ['projectId'],
    select: { projectId: true },
    orderBy: { projectId: 'asc' },
  });
  if (!projects.length) return;
  const { seen } = await serversSupport(SERVER_HEARTBEAT_CAPABILITY);
  for (let index = 0; index < projects.length; index += PROJECTS_AT_ONCE)
    await Promise.all(
      projects.slice(index, index + PROJECTS_AT_ONCE).map(async (project) => {
        try {
          await evaluateProject(ch, project.projectId, seen > 0);
        } catch {
          console.error(JSON.stringify({ level: 'error', event: 'alert.evaluation_crashed', projectId: project.projectId }));
        }
      }),
    );
}
