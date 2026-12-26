import {
  type ApiKey,
  acceptInviteLinkResponseSchema,
  caseDetailSchema,
  type CaseSearch,
  caseSearchResponseSchema,
  type CreateCase,
  customerSummarySchema,
  internalSummarySchema,
  type ListCases,
  listCasesResponseSchema,
  relatedEvidenceResponseSchema,
  type ReopenCase,
  type ResolveCase,
  type ShareCase,
  type SupportLookup,
  supportLookupResponseSchema,
  supportSettingsSchema,
  type UpdateCase,
  type UpdateCaseEvidence,
  type UpdateSupportSettings,
  type createApiKeySchema,
  createProjectResponseSchema,
  createWebhookResponseSchema,
  type createWebhookSchema,
  type EntityKind,
  type EntityProfileQuery,
  type EntitySort,
  type ExportQuery,
  entityListResponseSchema,
  entityMetadataSchema,
  entityProfileSchema,
  consoleEventDetailSchema,
  eventSchema,
  exportStatusSchema,
  facetResponseSchema,
  fieldsResponseSchema,
  histogramResponseSchema,
  type InviteLink,
  ingestResponseSchema,
  invitationPreviewSchema,
  inviteLinkPreviewSchema,
  inviteLinkSchema,
  listWebhooksResponseSchema,
  meResponseSchema,
  overviewResponseSchema,
  type Project,
  parseJsonExact,
  projectSchema,
  projectSetupSchema,
  type QueryLang,
  queuedWebhookDeliverySchema,
  retentionStatusSchema,
  type rollApiKeySchema,
  rotateWebhookSecretResponseSchema,
  routes,
  type SavedView,
  sampleDataResponseSchema,
  savedViewSchema,
  searchResponseSchema,
  signupModeResponseSchema,
  suggestResponseSchema,
  type updateWebhookSchema,
  webhookEndpointSchema,
  workspaceNameSuggestionSchema,
  workspaceSetupSchema,
} from '@logbird/contracts';
import { z } from 'zod';
import { issuedKeyResponseSchema, issuedKeySchema } from '@/lib/api-keys';
import { lenientDeliveriesSchema } from '@/lib/webhooks';
import { timeoutError, toApiError } from './errors';

type Query = Record<string, string | number | boolean | null | undefined>;

interface RequestOptions {
  query?: Query;
  body?: unknown;
  signal?: AbortSignal;
  /** Overrides REQUEST_DEADLINE_MS for requests that legitimately run long (deleting a large project). */
  deadlineMs?: number;
}

/** Fill `:params` in a contract route path. */
export function pathFor(template: string, params: Record<string, string> = {}): string {
  return template.replace(/:(\w+)/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`Missing route param "${key}" for ${template}`);
    return encodeURIComponent(value);
  });
}

function withQuery(path: string, query?: Query): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || (value === '' && key !== 'targetType')) continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

/**
 * Longest the console waits for one API response. Past it the request is aborted and surfaces as a `timeout` error
 * with a retry, instead of a spinner that never ends.
 */
const REQUEST_DEADLINE_MS = 30_000;

export async function request<S extends z.ZodType>(schema: S, method: string, path: string, options: RequestOptions = {}): Promise<z.output<S>> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.deadlineMs ?? REQUEST_DEADLINE_MS);
  const forwardAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) forwardAbort();
  options.signal?.addEventListener('abort', forwardAbort, { once: true });
  try {
    const response = await fetch(withQuery(path, options.query), {
      method,
      credentials: 'same-origin',
      signal: controller.signal,
      headers: options.body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    if (!response.ok) throw await toApiError(response);
    if (response.status === 204) return schema.parse({ ok: true });
    // Exact parsing keeps digits a double cannot hold (64-bit ids in raw payloads) as the server sent them.
    const json: unknown = parseJsonExact(await response.text());
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      console.error(`[api] ${method} ${path} returned an unexpected shape`, parsed.error.issues);
      throw parsed.error;
    }
    return parsed.data;
  } catch (error) {
    if (timedOut) throw timeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', forwardAbort);
  }
}

/** Lists are `{ data: [...] }` (contracts/console.ts). */
function listOf<T extends z.ZodType>(item: T) {
  return z.object({ data: z.array(item) }).transform((v) => v.data);
}

const ok = z.unknown().transform(() => true as const);

/** better-auth may omit `image`; the contract wants `string | null`. */
const meResponse = z.preprocess((value) => {
  const v = value as { user?: { image?: unknown } } | null;
  if (v?.user && v.user.image === undefined) return { ...v, user: { ...v.user, image: null } };
  return value;
}, meResponseSchema);

export interface RangeParams {
  from?: string;
  to?: string;
  q?: string;
  /** Language of `q`; omitted = the query language. */
  lang?: QueryLang;
}

/** `lang` is sent only for SQL so query-language URLs stay unchanged. */
export const langParam = (lang: QueryLang | undefined) => (lang === 'sql' ? 'sql' : undefined);

export const api = {
  me: (signal?: AbortSignal) => request(meResponse, 'GET', routes.me.path, { signal }),

  projects: {
    list: (signal?: AbortSignal) => request(listOf(projectSchema), 'GET', routes.projects.list.path, { signal }),
    get: (projectId: string, signal?: AbortSignal) => request(projectSchema, 'GET', pathFor(routes.projects.get.path, { projectId }), { signal }),
    create: (body: { name: string; description?: string; retentionDays: number }) =>
      request(createProjectResponseSchema, 'POST', routes.projects.create.path, { body }),
    update: (
      projectId: string,
      body: {
        name?: string;
        description?: string | null;
        retentionDays?: number;
        confirm?: string;
        retentionReviewed?: true;
        setupDismissed?: boolean;
      },
    ) => request(projectSchema, 'PATCH', pathFor(routes.projects.update.path, { projectId }), { body }) as Promise<Project>,
    /** Large projects purge their events synchronously: allow minutes, not the usual 30 s deadline. */
    remove: (projectId: string, confirm: string) =>
      request(ok, 'DELETE', pathFor(routes.projects.remove.path, { projectId }), { query: { confirm }, deadlineMs: 10 * 60_000 }),
    /** `preview` (days) also counts the events a lower retention window would delete. */
    retention: (projectId: string, preview?: number, signal?: AbortSignal) =>
      request(retentionStatusSchema, 'GET', pathFor(routes.projects.retention.path, { projectId }), { query: { preview }, signal }),
    /** Integration checklist, computed server-side from real state. Cheap enough to poll every few seconds. */
    setup: (projectId: string, signal?: AbortSignal) =>
      request(projectSetupSchema, 'GET', pathFor(routes.projects.setup.path, { projectId }), { signal }),
    loadSampleData: (projectId: string) => request(sampleDataResponseSchema, 'POST', pathFor(routes.projects.sampleData.path, { projectId })),
    removeSampleData: (projectId: string) => request(ok, 'DELETE', pathFor(routes.projects.removeSampleData.path, { projectId })),
  },

  /** Sign-up mode (open|restricted) and, signed in, whether this account may create a workspace. Never the approved domains. */
  signupMode: (signal?: AbortSignal) => request(signupModeResponseSchema, 'GET', routes.signupMode.path, { signal }),
  /** Onboarding pre-fill for the workspace name (null: personal mailbox, or that domain already has a workspace). */
  workspaceNameSuggestion: (signal?: AbortSignal) => request(workspaceNameSuggestionSchema, 'GET', routes.workspaceNameSuggestion.path, { signal }),

  /** Workspace setup summary + resumable onboarding target. */
  workspaceSetup: (signal?: AbortSignal) => request(workspaceSetupSchema, 'GET', routes.workspaceSetup.path, { signal }),

  invitations: {
    /** Public: works signed out. */
    preview: (invitationId: string, signal?: AbortSignal) =>
      request(invitationPreviewSchema, 'GET', pathFor(routes.invitations.preview.path, { invitationId }), { signal }),
  },

  /** Shareable join links. list/create/revoke: owner or admin of the active workspace. */
  inviteLinks: {
    list: (signal?: AbortSignal) => request(listOf(inviteLinkSchema), 'GET', routes.inviteLinks.list.path, { signal }) as Promise<InviteLink[]>,
    create: (body: { role: 'member' | 'admin'; expiresInDays: number; maxUses: number | null; allowedDomain: string | null }) =>
      request(inviteLinkSchema, 'POST', routes.inviteLinks.create.path, { body }) as Promise<InviteLink>,
    revoke: (linkId: string) => request(ok, 'DELETE', pathFor(routes.inviteLinks.revoke.path, { linkId })),
    /** Public: works signed out. */
    preview: (token: string, signal?: AbortSignal) =>
      request(inviteLinkPreviewSchema, 'GET', pathFor(routes.inviteLinks.preview.path, { token }), { signal }),
    /** Joins the signed-in user and makes the workspace active on the session. */
    accept: (token: string) => request(acceptInviteLinkResponseSchema, 'POST', pathFor(routes.inviteLinks.accept.path, { token })),
  },

  /** Webhook endpoints (owners and admins only, reads included: a stored URL can itself be a credential). */
  webhooks: {
    list: (projectId: string, signal?: AbortSignal) =>
      request(listWebhooksResponseSchema, 'GET', pathFor(routes.webhooks.list.path, { projectId }), { signal }).then((r) => r.data),
    /** The secret is returned once, here and by rotateSecret: never store the response. */
    create: (projectId: string, body: z.input<typeof createWebhookSchema>) =>
      request(createWebhookResponseSchema, 'POST', pathFor(routes.webhooks.create.path, { projectId }), { body }),
    get: (projectId: string, id: string, signal?: AbortSignal) =>
      request(webhookEndpointSchema, 'GET', pathFor(routes.webhooks.get.path, { projectId, id }), { signal }),
    update: (projectId: string, id: string, body: z.input<typeof updateWebhookSchema>) =>
      request(webhookEndpointSchema, 'PATCH', pathFor(routes.webhooks.update.path, { projectId, id }), { body }),
    remove: (projectId: string, id: string) => request(ok, 'DELETE', pathFor(routes.webhooks.remove.path, { projectId, id })),
    /** Queue a test ping (202). 409 while the endpoint is off or held. */
    test: (projectId: string, id: string) => request(queuedWebhookDeliverySchema, 'POST', pathFor(routes.webhooks.test.path, { projectId, id })),
    /** Recent deliveries, 20 per page, newest first; kept 30 days. */
    deliveries: (projectId: string, id: string, query: { status?: string; cursor?: string }, signal?: AbortSignal) =>
      request(lenientDeliveriesSchema, 'GET', pathFor(routes.webhooks.deliveries.path, { projectId, id }), { query, signal }),
    /** Queue a delivery again (202). 409 while it is already pending, or while the endpoint is off or held. */
    resend: (projectId: string, id: string, deliveryId: string) =>
      request(queuedWebhookDeliverySchema, 'POST', pathFor(routes.webhooks.resend.path, { projectId, id, deliveryId })),
    rotateSecret: (projectId: string, id: string, overlapSeconds: number) =>
      request(rotateWebhookSecretResponseSchema, 'POST', pathFor(routes.webhooks.rotateSecret.path, { projectId, id }), { body: { overlapSeconds } }),
  },
  keys: {
    list: (projectId: string, signal?: AbortSignal) =>
      request(listOf(issuedKeySchema), 'GET', pathFor(routes.keys.list.path, { projectId }), { signal }) as Promise<ApiKey[]>,
    // Tolerant of servers older than scoped keys: the secret is never lost to a parse error (see issuedKeySchema).
    create: (projectId: string, body: z.input<typeof createApiKeySchema>) =>
      request(issuedKeyResponseSchema, 'POST', pathFor(routes.keys.create.path, { projectId }), { body }),
    revoke: (projectId: string, keyId: string) => request(ok, 'DELETE', pathFor(routes.keys.revoke.path, { projectId, keyId })),
    /**
     * Replacement with the same name, kind, scope and origins; the old key stays valid until revoked. Without
     * `expiresAt` it keeps the old key's expiry (an expired key needs a new one: 409 `key_expired`). Secret returned once.
     */
    roll: (projectId: string, keyId: string, body: z.input<typeof rollApiKeySchema> = {}) =>
      request(issuedKeyResponseSchema, 'POST', pathFor(routes.keys.roll.path, { projectId, keyId }), { body }),
  },

  events: {
    search: (projectId: string, query: RangeParams & { cursor?: string; limit?: number; order?: 'asc' | 'desc' }, signal?: AbortSignal) =>
      request(searchResponseSchema, 'GET', pathFor(routes.events.search.path, { projectId }), { query: { ...query }, signal }),
    get: (projectId: string, eventId: string, signal?: AbortSignal) =>
      request(consoleEventDetailSchema, 'GET', pathFor(routes.events.get.path, { projectId, eventId }), { signal }),
    /** Events with `receivedAt >= since`, newest arrivals first (polling tail); `beforeReceivedAt` + `beforeId` page older arrivals. */
    live: (
      projectId: string,
      query: { since: string; q?: string; lang?: QueryLang; limit?: number; beforeReceivedAt?: string; beforeId?: string },
      signal?: AbortSignal,
    ) => request(z.array(eventSchema), 'GET', pathFor(routes.events.live.path, { projectId }), { query: { ...query }, signal }),
    histogram: (projectId: string, query: RangeParams & { interval?: number }, signal?: AbortSignal) =>
      request(histogramResponseSchema, 'GET', pathFor(routes.events.histogram.path, { projectId }), { query: { ...query }, signal }),
    facets: (projectId: string, query: RangeParams & { field: string; limit?: number; by?: string }, signal?: AbortSignal) =>
      request(facetResponseSchema, 'GET', pathFor(routes.events.facets.path, { projectId }), { query: { ...query }, signal }),
    /** Every event sharing `context.operationId`, oldest first. */
    operation: (projectId: string, operationId: string, signal?: AbortSignal) =>
      request(z.array(eventSchema), 'GET', pathFor(routes.events.operation.path, { projectId, operationId }), { signal }),
    testEvent: (projectId: string) => request(ingestResponseSchema, 'POST', pathFor(routes.events.testEvent.path, { projectId }), { body: {} }),
    exportUrl: (projectId: string, query: ExportQuery) => withQuery(pathFor(routes.events.export.path, { projectId }), { ...query }),
  },

  overview: (projectId: string, query: RangeParams, signal?: AbortSignal) =>
    request(overviewResponseSchema, 'GET', pathFor(routes.overview.path, { projectId }), { query: { ...query }, signal }),

  entities: {
    list: (
      projectId: string,
      query: { kind: EntityKind; q?: string; id?: string; type?: string; sort?: EntitySort; limit?: number; cursor?: string },
      signal?: AbortSignal,
    ) => request(entityListResponseSchema, 'GET', pathFor(routes.entities.list.path, { projectId }), { query: { ...query }, signal }),
    profile: (projectId: string, kind: EntityKind, entityId: string, query: EntityProfileQuery, signal?: AbortSignal) =>
      request(entityProfileSchema, 'GET', pathFor(routes.entities.profile.path, { projectId, kind, entityId }), { query: { ...query }, signal }),
    metadata: (projectId: string, kind: EntityKind, entityId: string, targetType?: string, signal?: AbortSignal) =>
      request(entityMetadataSchema, 'GET', pathFor(routes.entities.metadata.path, { projectId, kind, entityId }), { query: { targetType }, signal }),
  },

  fields: (projectId: string, query: RangeParams, signal?: AbortSignal) =>
    request(fieldsResponseSchema, 'GET', pathFor(routes.fields.path, { projectId }), { query: { ...query }, signal }),

  /** Value autocomplete for the query bar. */
  suggest: (projectId: string, query: { field: string; prefix?: string; limit?: number }, signal?: AbortSignal) =>
    request(suggestResponseSchema, 'GET', pathFor(routes.suggest.path, { projectId }), { query: { ...query }, signal }),

  views: {
    list: (projectId: string, signal?: AbortSignal) =>
      request(listOf(savedViewSchema), 'GET', pathFor(routes.views.list.path, { projectId }), { signal }) as Promise<SavedView[]>,
    create: (projectId: string, body: { name: string; description: string | null; state: SavedView['state'] }) =>
      request(savedViewSchema, 'POST', pathFor(routes.views.create.path, { projectId }), { body }) as Promise<SavedView>,
    remove: (projectId: string, viewId: string) => request(ok, 'DELETE', pathFor(routes.views.remove.path, { projectId, viewId })),
  },

  /** Support cases. Customer references travel in request bodies, never in a URL. */
  cases: {
    lookup: (projectId: string, body: SupportLookup, signal?: AbortSignal) =>
      request(supportLookupResponseSchema, 'POST', pathFor(routes.cases.lookup.path, { projectId }), { body, signal }),
    settings: (projectId: string, signal?: AbortSignal) =>
      request(supportSettingsSchema, 'GET', pathFor(routes.cases.settings.path, { projectId }), { signal }),
    updateSettings: (projectId: string, body: UpdateSupportSettings) =>
      request(supportSettingsSchema, 'PATCH', pathFor(routes.cases.updateSettings.path, { projectId }), { body }),
    list: (projectId: string, body: ListCases, signal?: AbortSignal) =>
      request(listCasesResponseSchema, 'POST', pathFor(routes.cases.list.path, { projectId }), { body, signal }),
    create: (projectId: string, body: CreateCase) => request(caseDetailSchema, 'POST', pathFor(routes.cases.create.path, { projectId }), { body }),
    get: (projectId: string, caseId: string, signal?: AbortSignal) =>
      request(caseDetailSchema, 'GET', pathFor(routes.cases.get.path, { projectId, caseId }), { signal }),
    update: (projectId: string, caseId: string, body: UpdateCase) =>
      request(caseDetailSchema, 'PATCH', pathFor(routes.cases.update.path, { projectId, caseId }), { body }),
    share: (projectId: string, caseId: string, body: ShareCase) =>
      request(caseDetailSchema, 'PUT', pathFor(routes.cases.share.path, { projectId, caseId }), { body }),
    evidence: (projectId: string, caseId: string, body: UpdateCaseEvidence) =>
      request(caseDetailSchema, 'POST', pathFor(routes.cases.evidence.path, { projectId, caseId }), { body }),
    search: (projectId: string, caseId: string, body: CaseSearch, signal?: AbortSignal) =>
      request(caseSearchResponseSchema, 'POST', pathFor(routes.cases.search.path, { projectId, caseId }), { body, signal }),
    related: (projectId: string, caseId: string, eventId: string, signal?: AbortSignal) =>
      request(relatedEvidenceResponseSchema, 'POST', pathFor(routes.cases.related.path, { projectId, caseId }), { body: { eventId }, signal }),
    internalSummary: (projectId: string, caseId: string, signal?: AbortSignal) =>
      request(internalSummarySchema, 'GET', pathFor(routes.cases.internalSummary.path, { projectId, caseId }), { signal }),
    customerSummary: (projectId: string, caseId: string, signal?: AbortSignal) =>
      request(customerSummarySchema, 'GET', pathFor(routes.cases.customerSummary.path, { projectId, caseId }), { signal }),
    resolve: (projectId: string, caseId: string, body: ResolveCase) =>
      request(caseDetailSchema, 'POST', pathFor(routes.cases.resolve.path, { projectId, caseId }), { body }),
    reopen: (projectId: string, caseId: string, body: ReopenCase) =>
      request(caseDetailSchema, 'POST', pathFor(routes.cases.reopen.path, { projectId, caseId }), { body }),
  },

  workspaceActivity: (query: RangeParams & { cursor?: string; limit?: number }, signal?: AbortSignal) =>
    request(searchResponseSchema, 'GET', routes.workspaceActivity.path, { query: { ...query }, signal }),
  exportStatus: (exportId: string, signal?: AbortSignal) =>
    request(exportStatusSchema, 'GET', pathFor(routes.exportStatus.path, { exportId }), { signal }),
};
