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
import { pathFor, request } from './client';
import { ApiRequestError } from './errors';
import { keys, shouldRetry } from './queries';

/** Rules are evaluated every minute. */
const REFRESH_MS = 30_000;

const { alerts } = routes;

export const alertsApi = {
  rules: (projectId: string, signal?: AbortSignal) =>
    request(alertRuleListSchema, alerts.list.method, pathFor(alerts.list.path, { projectId }), { signal }).then((r) => r.data),
  create: (projectId: string, body: CreateAlertRule) =>
    request(alertRuleSchema, alerts.create.method, pathFor(alerts.create.path, { projectId }), { body }),
  update: (projectId: string, ruleId: string, body: UpdateAlertRule) =>
    request(alertRuleSchema, alerts.update.method, pathFor(alerts.update.path, { projectId, ruleId }), { body }),
  remove: async (projectId: string, ruleId: string) => {
    await request(z.object({ ok: z.literal(true) }), alerts.remove.method, pathFor(alerts.remove.path, { projectId, ruleId }));
  },
  overview: (projectId: string, signal?: AbortSignal) =>
    request(alertOverviewSchema, alerts.overview.method, pathFor(alerts.overview.path, { projectId }), { signal }),
  preview: (projectId: string, query: AlertPreviewQuery, signal?: AbortSignal) =>
    request(alertPreviewSchema, alerts.preview.method, pathFor(alerts.preview.path, { projectId }), { query, signal }),
  incidents: (projectId: string, ruleId: string, query: { status?: IncidentStatus; cursor?: string }, signal?: AbortSignal) =>
    request(alertIncidentListSchema, alerts.incidents.method, pathFor(alerts.incidents.path, { projectId, ruleId }), { query, signal }),
  /** Without `incidentIds`, every open alert of the rule. */
  acknowledge: (projectId: string, ruleId: string, body: { incidentIds?: string[]; note?: string }) =>
    request(acknowledgeAlertResponseSchema, alerts.acknowledge.method, pathFor(alerts.acknowledge.path, { projectId, ruleId }), { body }).then(
      (r): AlertIncident[] => r.data,
    ),
  test: (projectId: string, ruleId: string) => request(alertTestResponseSchema, alerts.test.method, pathFor(alerts.test.path, { projectId, ruleId })),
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
