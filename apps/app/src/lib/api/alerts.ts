import {
  type AlertIncident,
  type AlertRule,
  type alertPreviewQuerySchema,
  acknowledgeAlertResponseSchema,
  alertIncidentListSchema,
  alertOverviewSchema,
  alertPreviewSchema,
  alertRuleListSchema,
  alertRuleSchema,
  alertTestResponseSchema,
  type CreateAlertRule,
  routes,
  type UpdateAlertRule,
} from '@logbird/contracts';
import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';
import { z } from 'zod';
import { ApiRequestError, timeoutError, toApiError } from './errors';
import { keys, shouldRetry } from './queries';

const DEADLINE_MS = 30_000;
/** Rules are evaluated every minute. */
const REFRESH_MS = 30_000;

async function send<S extends z.ZodType>(
  schema: S,
  route: { method: string; path: string },
  params: { projectId: string; ruleId?: string },
  { query = {}, body, signal }: { query?: Record<string, string | number | undefined>; body?: unknown; signal?: AbortSignal } = {},
): Promise<z.output<S>> {
  const path = route.path.replace(/:(projectId|ruleId)/g, (_, key: 'projectId' | 'ruleId') => encodeURIComponent(params[key] ?? ''));
  const search = new URLSearchParams(Object.entries(query).flatMap(([key, value]) => (value === undefined ? [] : [[key, String(value)]])));
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  try {
    const response = await fetch(search.size ? `${path}?${search}` : path, {
      method: route.method,
      credentials: 'same-origin',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw await toApiError(response);
    return schema.parse(response.status === 204 ? undefined : await response.json());
  } catch (error) {
    if (deadline.aborted && !signal?.aborted) throw timeoutError();
    throw error;
  }
}

const { alerts } = routes;

export const alertsApi = {
  rules: (projectId: string, signal?: AbortSignal) => send(alertRuleListSchema, alerts.list, { projectId }, { signal }).then((r) => r.data),
  create: (projectId: string, body: CreateAlertRule) => send(alertRuleSchema, alerts.create, { projectId }, { body }),
  update: (projectId: string, ruleId: string, body: UpdateAlertRule) => send(alertRuleSchema, alerts.update, { projectId, ruleId }, { body }),
  remove: (projectId: string, ruleId: string) => send(z.undefined(), alerts.remove, { projectId, ruleId }),
  overview: (projectId: string, signal?: AbortSignal) => send(alertOverviewSchema, alerts.overview, { projectId }, { signal }),
  preview: (projectId: string, query: AlertPreviewQuery, signal?: AbortSignal) =>
    send(alertPreviewSchema, alerts.preview, { projectId }, { query, signal }),
  incidents: (projectId: string, ruleId: string, query: { status?: IncidentStatus; cursor?: string }, signal?: AbortSignal) =>
    send(alertIncidentListSchema, alerts.incidents, { projectId, ruleId }, { query, signal }),
  /** Without `incidentIds`, every open alert of the rule. */
  acknowledge: (projectId: string, ruleId: string, body: { incidentIds?: string[]; note?: string }) =>
    send(acknowledgeAlertResponseSchema, alerts.acknowledge, { projectId, ruleId }, { body }).then((r): AlertIncident[] => r.data),
  test: (projectId: string, ruleId: string) => send(alertTestResponseSchema, alerts.test, { projectId, ruleId }),
};

export type AlertPreview = z.output<typeof alertPreviewSchema>;
export type IncidentStatus = 'open' | 'resolved';
export type AlertPreviewQuery = Pick<z.input<typeof alertPreviewQuerySchema>, 'kind' | 'q' | 'groupBy'> & {
  windowMinutes?: number;
  baselineMinutes?: number;
};

/** Everything about a project's alerts: invalidating it refreshes rules, open alerts, history and delivery together. */
export const alertsKey = (projectId: string) => [...keys.project(projectId), 'alerts'] as const;

export const alertRulesQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...alertsKey(projectId), 'rules'] as const,
    queryFn: ({ signal }) => alertsApi.rules(projectId, signal),
    refetchInterval: REFRESH_MS,
    retry: shouldRetry,
  });

export const alertOverviewQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...alertsKey(projectId), 'overview'] as const,
    queryFn: ({ signal }) => alertsApi.overview(projectId, signal),
    refetchInterval: REFRESH_MS,
    retry: shouldRetry,
  });

export const alertIncidentsQuery = (projectId: string, ruleId: string, status?: IncidentStatus) =>
  infiniteQueryOptions({
    queryKey: [...alertsKey(projectId), 'incidents', ruleId, status ?? null] as const,
    queryFn: ({ pageParam, signal }) => alertsApi.incidents(projectId, ruleId, { status, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: REFRESH_MS,
    retry: shouldRetry,
  });

export const alertPreviewQuery = (projectId: string, query: AlertPreviewQuery) =>
  queryOptions({
    queryKey: [...alertsKey(projectId), 'preview', query] as const,
    queryFn: ({ signal }) => alertsApi.preview(projectId, query, signal),
    retry: shouldRetry,
  });

/** What went wrong, in words, for the errors the alert screens can meet. */
export function alertErrorText(error: unknown): string {
  if (!(error instanceof ApiRequestError)) return 'Something went wrong. Try again.';
  switch (error.code) {
    case 'alert_mutation_busy':
      return 'Another change was being saved. Try again in a few seconds.';
    case 'alert_no_channel':
      return 'This rule cannot send to any of its recipients. Edit the rule to change them.';
    case 'alert_rate_limited':
      return 'This project reached its hourly limit of alert emails. Try again later.';
    case 'alert_channel_scoped':
      return 'A webhook limited to one tenant or record cannot receive alerts.';
    default:
      return error.message;
  }
}

/** Wait out a short lock on the project instead of failing the first try. */
const isAlertBusy = (error: unknown): error is ApiRequestError => error instanceof ApiRequestError && error.code === 'alert_mutation_busy';
export const alertMutationRetry = {
  retry: (failures: number, error: unknown) => isAlertBusy(error) && failures < 3,
  retryDelay: (_failures: number, error: unknown) => ((isAlertBusy(error) && error.retryAfter) || 3) * 1000,
};

/** Muted now: until someone unmutes it, or until a time still ahead. */
export const isMuted = (rule: Pick<AlertRule, 'muted' | 'mutedUntil'>, now = Date.now()) =>
  rule.muted || (rule.mutedUntil !== null && Date.parse(rule.mutedUntil) > now);
