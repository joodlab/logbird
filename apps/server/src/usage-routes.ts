import { projectStorageEstimates } from '@logbird/clickhouse';
import { type UsageFigure, usageQuerySchema, type WorkspaceUsage, workspaceUsageSchema } from '@logbird/contracts';
import { databaseClock, monthStart, monthUsage, nextMonth, prisma, workspaceLimits } from '@logbird/database';
import { Hono } from 'hono';
import { validator } from 'hono-openapi';
import { clickhouse } from './clickhouse';
import { env } from './env';
import { ApiError } from './errors';
import { requireSession } from './middlewares';
import { requireRole } from './middlewares/require-role';
import { doc } from './openapi';
import type { AppEnv } from './types';
import { limitPolicy, requestCounts } from './usage-metering';

const UNKNOWN: UsageFigure = { value: null, basis: 'unknown' };

export async function workspaceUsage(organizationId: string, requested?: string): Promise<WorkspaceUsage> {
  const now = await databaseClock();
  const current = monthStart(now);
  const month = requested ? new Date(`${requested}-01T00:00:00.000Z`) : current;
  if (month > current) throw new ApiError(422, 'validation_error', 'This month has not started.');
  // This server's own counts, so an owner sees the queries just made. Other replicas write theirs within seconds.
  await requestCounts.flush();
  const [workspace, usage, projects, limits] = await Promise.all([
    prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { createdAt: true } }),
    monthUsage(organizationId, month),
    prisma.project.findMany({ where: { organizationId }, select: { id: true, name: true }, orderBy: { createdAt: 'asc' } }),
    workspaceLimits(organizationId, limitPolicy),
  ]);
  const storage = await projectStorageEstimates(
    clickhouse,
    projects.map((project) => project.id),
  ).catch(() => null);

  const to = nextMonth(month);
  const { meteredSince } = usage;
  const counted = meteredSince !== null && meteredSince < to;
  // Nothing was missed if counting began before the month did, or before the workspace existed.
  const complete = counted && (meteredSince <= month || meteredSince <= workspace.createdAt);
  const events = (value: number): UsageFigure => (counted ? { value, basis: complete ? 'measured' : 'at_least' } : UNKNOWN);
  const atLeast = (value: number): UsageFigure => (counted ? { value, basis: 'at_least' } : UNKNOWN);
  const stored = (bytes: number | undefined): UsageFigure => (bytes === undefined ? UNKNOWN : { value: bytes, basis: 'estimated' });
  const remaining = (limit: number | null, used: number) => (limit === null ? null : Math.max(0, limit - used));

  const days = new Map<string, typeof usage.days>();
  for (const row of usage.days) days.set(row.projectId, [...(days.get(row.projectId) ?? []), row]);
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const deleted = [...days.keys()].filter((id) => !names.has(id));
  return workspaceUsageSchema.parse({
    workspaceId: organizationId,
    period: { month: month.toISOString().slice(0, 7), from: month.toISOString(), to: to.toISOString() },
    meteredSince: meteredSince?.toISOString() ?? null,
    events: events(usage.confirmed),
    unsettledEvents: usage.unsettled,
    queries: atLeast(usage.requests.queries),
    storage: stored(storage ? [...storage.values()].reduce((sum, bytes) => sum + bytes, 0) : undefined),
    refused: {
      events: atLeast(usage.requests.refusedEvents),
      queries: atLeast(usage.requests.refusedQueries),
      rateLimitedRequests: atLeast(usage.requests.rateLimitedRequests),
    },
    limits:
      month < current
        ? null
        : {
            events: { ...limits.events, remaining: remaining(limits.events.limit, usage.confirmed + usage.unsettled) },
            queries: { ...limits.queries, remaining: remaining(limits.queries.limit, usage.requests.queries) },
            resetsAt: to.toISOString(),
          },
    ...(month < current || !limits.plan ? {} : { plan: limits.plan }),
    rateLimits: {
      ingest: env.INGEST_RATE_LIMIT_PER_MINUTE,
      read: env.READ_RATE_LIMIT_PER_MINUTE,
      viewerRead: env.VIEWER_READ_RATE_LIMIT_PER_MINUTE,
    },
    projects: [...projects.map((project) => project.id), ...deleted].map((id) => {
      const rows = days.get(id) ?? [];
      return {
        id,
        name: names.get(id) ?? null,
        events: events(rows.reduce((sum, row) => sum + row.events, 0)),
        storage: stored(storage?.get(id)),
        days: rows.map(({ day, events: value }) => ({ day, events: value })),
      };
    }),
  } satisfies WorkspaceUsage);
}

/** Owners only: volume and limits are the workspace's commercial terms, not something every member needs to see. */
export const usageRoutes = new Hono<AppEnv>().get(
  '/workspace/usage',
  requireSession,
  doc('Workspace usage and limits', workspaceUsageSchema),
  validator('query', usageQuerySchema, (r) => {
    if (!r.success) throw new ApiError(422, 'validation_error', 'Use month=YYYY-MM.', r.error);
  }),
  async (c) => {
    const { organizationId } = await requireRole(c, ['owner']);
    c.header('Cache-Control', 'private, no-store');
    return c.json(await workspaceUsage(organizationId, c.req.valid('query').month));
  },
);
