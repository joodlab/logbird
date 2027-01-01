/**
 * Route table shared by apps/server (implements) and apps/app (consumes).
 * Paths are relative to the server origin. The app reaches them through a same-origin
 * `/api` + `/v1` proxy in dev (see docs/SPEC.md §5), so the browser never deals with CORS.
 *
 * Auth:
 *  - `session`: better-auth cookie; caller must be a member of the project's organization.
 *  - `ingestKey` / `readKey`: `Authorization: Bearer lb_ingest_…` / `lb_read_…` bound to one project.
 */
export const routes = {
  // better-auth handler (email OTP, organizations, sessions)
  auth: '/api/auth/*',

  me: { method: 'GET', path: '/api/me', auth: 'session' },
  /** Self-only session mutations. Evidence and exactly the selected ids commit atomically. */
  sessions: {
    signOut: { method: 'POST', path: '/api/session/sign-out', auth: 'session' },
    revoke: { method: 'POST', path: '/api/sessions/revoke', auth: 'session' },
    revokeAll: { method: 'POST', path: '/api/sessions/revoke-all', auth: 'session' },
    revokeOthers: { method: 'POST', path: '/api/sessions/revoke-others', auth: 'session' },
  },
  workspace: { method: 'PATCH', path: '/api/workspace', auth: 'session' },
  /** Owner-only, typed slug, purges every event first (./lifecycle.ts). POST again to retry an unfinished deletion. */
  workspaceDeletion: {
    status: { method: 'GET', path: '/api/workspace/deletion', auth: 'session' },
    request: { method: 'POST', path: '/api/workspace/deletion', auth: 'session' },
  },
  /** One ZIP of the workspace's settings, activity and events (./workspace-export.ts). Owners only. */
  workspaceExport: { method: 'GET', path: '/api/workspace/export', auth: 'session' },
  /** Self-only (./lifecycle.ts): what it would do, an emailed code, then the deletion. */
  accountDeletion: {
    preview: { method: 'GET', path: '/api/account/deletion', auth: 'session' },
    sendCode: { method: 'POST', path: '/api/account/deletion/code', auth: 'session' },
    confirm: { method: 'POST', path: '/api/account/deletion', auth: 'session' },
  },
  /** Sign-up mode only (SignupModeResponse, ./auth.ts), never the approved domains: works signed out. */
  signupMode: { method: 'GET', path: '/api/signup-mode', auth: 'none' },

  projects: {
    list: { method: 'GET', path: '/api/projects', auth: 'session' },
    create: { method: 'POST', path: '/api/projects', auth: 'session' },
    get: { method: 'GET', path: '/api/projects/:projectId', auth: 'session' },
    update: { method: 'PATCH', path: '/api/projects/:projectId', auth: 'session' },
    /** Requires ?confirm=<project slug>. */
    remove: { method: 'DELETE', path: '/api/projects/:projectId', auth: 'session' },
    /** Retention status for Settings → Retention (oldest event, last purge run). */
    retention: { method: 'GET', path: '/api/projects/:projectId/retention', auth: 'session' },
    /** Setup checklist (ProjectSetup, ./setup.ts). Cheap to poll: the first-event step polls it every few seconds. */
    setup: { method: 'GET', path: '/api/projects/:projectId/setup', auth: 'session' },
    /** Load (POST → SampleDataResponse) or remove (DELETE → 204) synthetic sample events. */
    sampleData: { method: 'POST', path: '/api/projects/:projectId/sample-data', auth: 'session' },
    removeSampleData: { method: 'DELETE', path: '/api/projects/:projectId/sample-data', auth: 'session' },
  },
  webhooks: {
    list: { method: 'GET', path: '/api/projects/:projectId/webhooks', auth: 'session' },
    create: { method: 'POST', path: '/api/projects/:projectId/webhooks', auth: 'session' },
    get: { method: 'GET', path: '/api/projects/:projectId/webhooks/:id', auth: 'session' },
    update: { method: 'PATCH', path: '/api/projects/:projectId/webhooks/:id', auth: 'session' },
    remove: { method: 'DELETE', path: '/api/projects/:projectId/webhooks/:id', auth: 'session' },
    rotateSecret: { method: 'POST', path: '/api/projects/:projectId/webhooks/:id/rotate-secret', auth: 'session' },
    test: { method: 'POST', path: '/api/projects/:projectId/webhooks/:id/test', auth: 'session' },
    deliveries: { method: 'GET', path: '/api/projects/:projectId/webhooks/:id/deliveries', auth: 'session' },
    resend: { method: 'POST', path: '/api/projects/:projectId/webhooks/:id/deliveries/:deliveryId/resend', auth: 'session' },
  },
  /** Alert rules, incidents and the alerts dashboard (./alerts.ts). Owners and admins manage rules; members read and acknowledge. */
  alerts: {
    list: { method: 'GET', path: '/api/projects/:projectId/alerts', auth: 'session' },
    create: { method: 'POST', path: '/api/projects/:projectId/alerts', auth: 'session' },
    overview: { method: 'GET', path: '/api/projects/:projectId/alerts/overview', auth: 'session' },
    preview: { method: 'GET', path: '/api/projects/:projectId/alerts/preview', auth: 'session' },
    get: { method: 'GET', path: '/api/projects/:projectId/alerts/:ruleId', auth: 'session' },
    update: { method: 'PATCH', path: '/api/projects/:projectId/alerts/:ruleId', auth: 'session' },
    remove: { method: 'DELETE', path: '/api/projects/:projectId/alerts/:ruleId', auth: 'session' },
    incidents: { method: 'GET', path: '/api/projects/:projectId/alerts/:ruleId/incidents', auth: 'session' },
    acknowledge: { method: 'POST', path: '/api/projects/:projectId/alerts/:ruleId/acknowledge', auth: 'session' },
    test: { method: 'POST', path: '/api/projects/:projectId/alerts/:ruleId/test', auth: 'session' },
  },
  keys: {
    list: { method: 'GET', path: '/api/projects/:projectId/keys', auth: 'session' },
    create: { method: 'POST', path: '/api/projects/:projectId/keys', auth: 'session' },
    revoke: { method: 'DELETE', path: '/api/projects/:projectId/keys/:keyId', auth: 'session' },
    /**
     * Roll a key (→ 201 CreateApiKeyResponse): creates a replacement with the same name and kind and returns its secret
     * once. The old key keeps working until it is revoked, so the new one can be deployed first.
     */
    roll: { method: 'POST', path: '/api/projects/:projectId/keys/:keyId/roll', auth: 'session' },
  },
  events: {
    search: { method: 'GET', path: '/api/projects/:projectId/events', auth: 'session' },
    get: { method: 'GET', path: '/api/projects/:projectId/events/:eventId', auth: 'session' },
    live: { method: 'GET', path: '/api/projects/:projectId/live', auth: 'session' }, // ?since=<iso>&q= → newest events (polling tail)
    histogram: { method: 'GET', path: '/api/projects/:projectId/histogram', auth: 'session' },
    facets: { method: 'GET', path: '/api/projects/:projectId/facets', auth: 'session' },
    operation: { method: 'GET', path: '/api/projects/:projectId/operations/:operationId', auth: 'session' },
    export: { method: 'GET', path: '/api/projects/:projectId/export', auth: 'session' }, // exportQuerySchema; streamed
    testEvent: { method: 'POST', path: '/api/projects/:projectId/test-event', auth: 'session' },
  },
  /** Opt-in retention locks and pauses, and the export approval rule (./evidence.ts). Release takes two workspace owners. */
  safeguards: {
    list: { method: 'GET', path: '/api/projects/:projectId/safeguards', auth: 'session' },
    create: { method: 'POST', path: '/api/projects/:projectId/safeguards', auth: 'session' },
    requestRelease: { method: 'POST', path: '/api/projects/:projectId/safeguards/:safeguardId/release-request', auth: 'session' },
    withdrawRelease: { method: 'DELETE', path: '/api/projects/:projectId/safeguards/:safeguardId/release-request', auth: 'session' },
    release: { method: 'POST', path: '/api/projects/:projectId/safeguards/:safeguardId/release', auth: 'session' },
  },
  /** Exports someone else approved first (./evidence.ts). `export` streams exactly what the request pinned. */
  evidenceRequests: {
    list: { method: 'GET', path: '/api/projects/:projectId/evidence-requests', auth: 'session' },
    create: { method: 'POST', path: '/api/projects/:projectId/evidence-requests', auth: 'session' },
    approve: { method: 'POST', path: '/api/projects/:projectId/evidence-requests/:requestId/approve', auth: 'session' },
    reject: { method: 'POST', path: '/api/projects/:projectId/evidence-requests/:requestId/reject', auth: 'session' },
    cancel: { method: 'POST', path: '/api/projects/:projectId/evidence-requests/:requestId/cancel', auth: 'session' },
    export: { method: 'GET', path: '/api/projects/:projectId/evidence-requests/:requestId/export', auth: 'session' },
  },
  evidenceSchedules: {
    list: { method: 'GET', path: '/api/projects/:projectId/evidence-schedules', auth: 'session' },
    create: { method: 'POST', path: '/api/projects/:projectId/evidence-schedules', auth: 'session' },
    remove: { method: 'DELETE', path: '/api/projects/:projectId/evidence-schedules/:scheduleId', auth: 'session' },
  },
  overview: { method: 'GET', path: '/api/projects/:projectId/overview', auth: 'session' },
  entities: {
    list: { method: 'GET', path: '/api/projects/:projectId/entities', auth: 'session' },
    profile: { method: 'GET', path: '/api/projects/:projectId/entities/:kind/:entityId', auth: 'session' },
    metadata: { method: 'GET', path: '/api/projects/:projectId/entities/:kind/:entityId/metadata', auth: 'session' },
  },
  fields: { method: 'GET', path: '/api/projects/:projectId/fields', auth: 'session' },
  /** Value autocomplete for the query bar (suggestQuerySchema → SuggestResponse, ./query.ts). */
  suggest: { method: 'GET', path: '/api/projects/:projectId/suggest', auth: 'session' },
  views: {
    list: { method: 'GET', path: '/api/projects/:projectId/views', auth: 'session' },
    create: { method: 'POST', path: '/api/projects/:projectId/views', auth: 'session' },
    remove: { method: 'DELETE', path: '/api/projects/:projectId/views/:viewId', auth: 'session' },
  },
  /** Support cases (./cases.ts). Reads that carry a customer reference are POST, so it never reaches a URL. */
  cases: {
    lookup: { method: 'POST', path: '/api/projects/:projectId/support/lookup', auth: 'session' },
    settings: { method: 'GET', path: '/api/projects/:projectId/support/settings', auth: 'session' },
    updateSettings: { method: 'PATCH', path: '/api/projects/:projectId/support/settings', auth: 'session' },
    list: { method: 'POST', path: '/api/projects/:projectId/cases/list', auth: 'session' },
    create: { method: 'POST', path: '/api/projects/:projectId/cases', auth: 'session' },
    get: { method: 'GET', path: '/api/projects/:projectId/cases/:caseId', auth: 'session' },
    update: { method: 'PATCH', path: '/api/projects/:projectId/cases/:caseId', auth: 'session' },
    share: { method: 'PUT', path: '/api/projects/:projectId/cases/:caseId/grants', auth: 'session' },
    evidence: { method: 'POST', path: '/api/projects/:projectId/cases/:caseId/evidence', auth: 'session' },
    search: { method: 'POST', path: '/api/projects/:projectId/cases/:caseId/search', auth: 'session' },
    related: { method: 'POST', path: '/api/projects/:projectId/cases/:caseId/related', auth: 'session' },
    internalSummary: { method: 'GET', path: '/api/projects/:projectId/cases/:caseId/summaries/internal', auth: 'session' },
    customerSummary: { method: 'GET', path: '/api/projects/:projectId/cases/:caseId/summaries/customer', auth: 'session' },
    resolve: { method: 'POST', path: '/api/projects/:projectId/cases/:caseId/resolve', auth: 'session' },
    reopen: { method: 'POST', path: '/api/projects/:projectId/cases/:caseId/reopen', auth: 'session' },
  },
  /** Logbird's own management actions (project/key/retention/member changes), dogfooded into ClickHouse. */
  workspaceActivity: { method: 'GET', path: '/api/workspace/activity', auth: 'session' },
  exportStatus: { method: 'GET', path: '/api/workspace/exports/:exportId', auth: 'session' },
  /** The signed manifest of a completed export (ExportManifestResponse, ./evidence.ts). */
  exportManifest: { method: 'GET', path: '/api/workspace/exports/:exportId/manifest', auth: 'session' },
  /** Metered usage and the limits in force (WorkspaceUsage, ./usage.ts). Owners only. */
  workspaceUsage: { method: 'GET', path: '/api/workspace/usage', auth: 'session' },
  /** Workspace setup summary + resumable onboarding target (WorkspaceSetup, ./setup.ts). */
  workspaceSetup: { method: 'GET', path: '/api/workspace/setup', auth: 'session' },
  /** Onboarding workspace-name pre-fill (WorkspaceNameSuggestion, ./api.ts). */
  workspaceNameSuggestion: { method: 'GET', path: '/api/onboarding/workspace-name', auth: 'session' },
  /**
   * Members & invitations use better-auth's organization endpoints under /api/auth/organization/*
   * (invite-member, list-invitations, get-invitation, accept-invitation, reject-invitation, cancel-invitation,
   * list-members, update-member-role, remove-member). Invite emails link to `${APP_URL}/accept-invitation/:id`.
   */
  invitations: {
    /** Public preview for the accept page (InvitationPreview, ./invitations.ts): works signed out, 404 when unknown. */
    preview: { method: 'GET', path: '/api/invitations/:invitationId', auth: 'none' },
  },
  /** Shareable join links (./invitations.ts). Create/list/revoke need owner/admin of the active workspace. */
  inviteLinks: {
    list: { method: 'GET', path: '/api/workspace/invite-links', auth: 'session' },
    create: { method: 'POST', path: '/api/workspace/invite-links', auth: 'session' },
    revoke: { method: 'DELETE', path: '/api/workspace/invite-links/:linkId', auth: 'session' },
    preview: { method: 'GET', path: '/api/invite-links/:token', auth: 'none' },
    accept: { method: 'POST', path: '/api/invite-links/:token/accept', auth: 'session' },
  },

  /* Public API used by SDKs and customer products */
  /**
   * Read routes accept a `read` key, a `scoped-read` key, or a viewer token (`Authorization: Bearer lbv1…`). A scoped
   * caller sees only events inside its scope: out-of-scope detail answers 404, and parents, child and operation counts,
   * facets and exports are scoped too. Viewer tokens are never accepted for ingest or management.
   */
  public: {
    ingest: { method: 'POST', path: '/v1/events', auth: 'ingestKey' },
    /** A producer outbox's `logbird.capture-health.v1` report (./capture-health.ts → CaptureHealthReceipt). */
    captureHealth: { method: 'POST', path: '/v1/capture-health', auth: 'ingestKey' },
    search: { method: 'GET', path: '/v1/events', auth: 'readKeyOrViewerToken' }, // publicSearchQuerySchema → SearchResponse
    get: { method: 'GET', path: '/v1/events/:eventId', auth: 'readKeyOrViewerToken' }, // → EventDetail (payload null when masked)
    /** Count/group by any field, including `attr.*` (#140). Not under /v1/events/: an event id may be "facets". */
    facets: { method: 'GET', path: '/v1/facets', auth: 'readKeyOrViewerToken' }, // publicFacetQuerySchema → FacetResponse
    /** Streamed csv | jsonl | jsonl-evidence (refused with 422 for masked scopes); audited as export.requested, then export.completed or export.failed. */
    export: { method: 'GET', path: '/v1/export', auth: 'readKeyOrViewerToken' }, // publicExportQuerySchema
    /** The signed manifest of an export this same key (or this same viewer token) completed. */
    exportManifest: { method: 'GET', path: '/v1/exports/:exportId/manifest', auth: 'readKeyOrViewerToken' },
    /** Public manifest-signing keys as a JWK Set. Pin your own copy: a key is not trustworthy because this server serves it. */
    integrityKeys: { method: 'GET', path: '/v1/integrity/keys', auth: 'none' },
    /** The history horizon (→ HistoryHorizon): the retention policy and the oldest event search finds for the caller, in its scope, or null. */
    project: { method: 'GET', path: '/v1/project', auth: 'readKeyOrViewerToken' },
    /** Mint a short-lived viewer token (viewerTokenRequestSchema → ViewerTokenResponse) with a read or scoped-read key. */
    viewerTokens: { method: 'POST', path: '/v1/viewer-tokens', auth: 'readKey' },
  },

  health: { method: 'GET', path: '/health', auth: 'none' },
  openapi: { method: 'GET', path: '/openapi.json', auth: 'none' },
} as const;
