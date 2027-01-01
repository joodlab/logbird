import { auth, authAuditContext, clearSessionCookies, setAuthAuditHandler } from '@logbird/auth';
import {
  CursorError,
  foreignMutationPending,
  isPendingMutationBlockingReads,
  isStoreMemoryPressure,
  QueryError,
  STORE_OVERLOADED_RETRY_AFTER_SECONDS,
  StoreOverloadedError,
} from '@logbird/clickhouse';
import { queryErrorDetailsSchema } from '@logbird/contracts';
import {
  isProjectHeldError,
  isWorkspaceDeletingError,
  isWorkspaceNeedsOwnerError,
  Prisma,
  ProjectBusyError,
  ProjectHeldError,
  prisma,
  WORKSPACE_DELETING,
  WORKSPACE_NEEDS_OWNER,
} from '@logbird/database';
import { checkWorkerProgress } from '@logbird/worker/progress-check';
import { failedRepairStatus } from '@logbird/worker/project-repair';
import { connection } from '@logbird/worker/queue';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { requestId } from 'hono/request-id';
import { secureHeaders } from 'hono/secure-headers';
import { generateSpecs } from 'hono-openapi';
import { z } from 'zod';
import { alertRoutes } from './alert-routes';
import { apiReferencePage } from './api-reference';
import { queueAuditEvent } from './audit-outbox';
import { recordFailedSignIn } from './auth-activity';
import { caseRoutes } from './case-routes';
import { clickhouse } from './clickhouse';
import { dataRoutes, publicRoutes } from './data-routes';
import { deleteFailureResponse } from './delete-errors';
import { env } from './env';
import { ApiError } from './errors';
import { evidenceRoutes } from './evidence-routes';
import { ingestReceiptFailureResponse } from './ingest-receipt-errors';
import { invitationRoutes } from './invitation-routes';
import { inviteLinkRoutes } from './invite-link-routes';
import { lifecycleRoutes } from './lifecycle-routes';
import { createHttpMetrics } from './metrics';
import { authorizeMutation } from './middlewares/require-role';
import { doc, documentProjectAccess, routeDoc } from './openapi';
import { auditDrainStatus } from './outbox-delivery';
import { otpBudget } from './otp-budget';
import { clientAddress, rateLimit } from './rate-limit';
import { boundedProbe, isUp, redisPing } from './readiness';
import { managementRoutes } from './routes';
import { sessionMutationOrigin, sessionRoutes } from './session-routes';
import { setupRoutes } from './setup-routes';
import { signupModeRoutes } from './signup-mode-routes';
import type { AppEnv } from './types';
import { usageRoutes } from './usage-routes';
import { webhookRoutes } from './webhook-routes';
import { workspaceExportRoutes } from './workspace-export';

export const app = new Hono<AppEnv>();
// Before every other middleware, because some of them answer, such as the sign-in rate limit.
export const httpMetrics = env.METRICS_PORT === undefined ? undefined : createHttpMetrics();
if (httpMetrics) app.use('*', httpMetrics.measure);
app.use('*', requestId());
app.use('*', secureHeaders({ strictTransportSecurity: env.APP_URL.startsWith('https:') ? 'max-age=31536000' : false }));
// Ingest has its own decoded streaming limit, including gzip.
app.use(
  '/api/*',
  bodyLimit({ maxSize: 5 * 1024 * 1024, onError: (c) => c.json({ error: { code: 'payload_too_large', message: 'Request exceeds 5 MB.' } }, 413) }),
);
app.use('/api/auth/*', rateLimit);
// After the per-client limit, so one client cannot run through many addresses' budgets faster than it allows.
app.use('/api/auth/*', otpBudget);
app.use('/api/session/*', rateLimit);
app.use('/api/sessions/*', rateLimit);
app.use('/api/account/*', rateLimit);
const EXPOSED_HEADERS = [
  'X-Logbird-Export-Id',
  'X-Logbird-Export-Schema',
  'X-Logbird-Range-From',
  'X-Logbird-Range-To',
  'X-Request-Id',
  'RateLimit-Limit',
  'RateLimit-Remaining',
  'RateLimit-Reset',
  'Retry-After',
];
/**
 * Browser access with viewer tokens (#138) to GET /v1/events[/:id], /v1/facets, /v1/export, its manifest and /v1/project. No cookies
 * are ever used (no Allow-Credentials). The preflight carries no Authorization header, so it is answered for any origin;
 * the actual response is readable only by an origin on the minting key's `embedOrigins` (other origins get 403
 * origin_not_allowed from requireReader). A 401 is readable by any origin so an embed can tell it must refresh its
 * token. Read keys never get CORS: they belong on servers.
 */
const viewerReadPath = (c: Context) =>
  /^\/v1\/(?:events(?:\/[^/]+)?|facets|export|exports\/[^/]+\/manifest|project)$/.test(c.req.path) &&
  (c.req.method === 'GET' || (c.req.method === 'OPTIONS' && c.req.header('access-control-request-method') === 'GET'));
app.use('/v1/*', async (c, next) => {
  const origin = c.req.header('origin');
  if (!viewerReadPath(c) || !origin) return next();
  if (c.req.method === 'OPTIONS') {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Access-Control-Allow-Methods', 'GET');
    c.header('Access-Control-Allow-Headers', 'authorization');
    c.header('Access-Control-Max-Age', '600');
    c.header('Vary', 'Origin');
    return c.body(null, 204);
  }
  await next();
  const reader = c.get('reader');
  if (c.res.status === 401 || (reader?.via === 'token' && reader.embedOrigins.includes(origin))) {
    c.res.headers.set('Access-Control-Allow-Origin', origin);
    c.res.headers.set('Access-Control-Expose-Headers', EXPOSED_HEADERS.join(','));
  }
  c.res.headers.append('Vary', 'Origin');
});
const consoleCors = cors({
  origin: [env.APP_URL, ...env.TRUSTED_ORIGINS.split(',').filter(Boolean)],
  credentials: true,
  exposeHeaders: EXPOSED_HEADERS,
});
// Viewer-token read paths use only the CORS above (no credentials, origins from the key).
app.use('*', (c, next) => (viewerReadPath(c) && c.req.header('origin') ? next() : consoleCors(c, next)));
app.use('*', async (c, next) => {
  const start = Date.now();
  await next();
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'http.request',
      requestId: c.get('requestId'),
      method: c.req.method,
      path: c.req.path.replace(/(\/api\/(?:invite-links|invitations)\/)[^/]+/g, '$1[redacted]'),
      status: c.res.status,
      durationMs: Date.now() - start,
    }),
  );
});
/** A pending mutation created outside Logbird is breaking reads (#268): a specific, retryable answer, never a 500. */
function storeMaintenanceBlocking(c: Context<AppEnv>) {
  c.header('Retry-After', '30');
  return c.json(
    {
      error: {
        code: 'store_maintenance_blocking',
        message: 'A maintenance operation on the event store is blocking reads. Retry in about 30 seconds.',
      },
    },
    503,
  );
}
/** ClickHouse as a whole ran out of memory (#353): the query is not at fault and succeeds once the store recovers. */
function storeOverloaded(c: Context<AppEnv>) {
  c.header('Retry-After', String(STORE_OVERLOADED_RETRY_AFTER_SECONDS));
  return c.json({ error: { code: 'store_overloaded', message: 'The event store is temporarily out of memory. Retry in about 30 seconds.' } }, 503);
}
app.onError(async (error, c) => {
  if (error instanceof ProjectBusyError) {
    c.header('Retry-After', '1');
    return c.json({ error: { code: 'project_busy', message: error.message } }, 503);
  }

  // A malformed cursor, or one minted under another scope (#138).
  if (error instanceof CursorError) return c.json({ error: { code: 'validation_error', message: error.message } }, 422);
  // Reads report server-wide memory pressure as StoreOverloadedError, never as a QueryError `limit`.
  if (error instanceof StoreOverloadedError) return storeOverloaded(c);
  // A pending foreign mutation whose predicate fails when a read applies it surfaces as a resource limit (ClickHouse
  // reports, say, its sleep cap as TOO_SLOW): name the real cause instead of telling the caller to narrow the range.
  if (error instanceof QueryError && error.details.reason === 'limit' && (await foreignMutationPending(clickhouse).catch(() => false)))
    return storeMaintenanceBlocking(c);
  if (error instanceof QueryError)
    return c.json({ error: { code: 'invalid_query', message: error.message, details: queryErrorDetailsSchema.parse(error.details) } }, 422);
  const receiptFailure = ingestReceiptFailureResponse(error);
  if (receiptFailure) {
    c.header('Retry-After', receiptFailure.retryAfter);
    return c.json(receiptFailure.body, receiptFailure.status);
  }
  if (error instanceof ApiError) {
    // Any error that knows when to retry says so (e.g. 503 maintenance_pending); these codes default to 1 s.
    if (
      error.retryAfter !== undefined ||
      error.code === 'retention_unavailable' ||
      error.code === 'ingest_pending' ||
      error.code === 'ingest_unavailable'
    )
      c.header('Retry-After', String(Math.max(1, Math.ceil(error.retryAfter ?? 1))));
    return c.json({ error: { code: error.code, message: error.message, details: error.details } }, error.status);
  }
  // The ApiKey roll fence (database backstop, #138). The API checks the same rule first, so this is a safety net.
  if (/logbird_api_key_roll_fence/.test(`${error.message} ${String((error as { cause?: unknown }).cause ?? '')}`))
    return c.json(
      { error: { code: 'key_restricted', message: 'A replacement key must keep the scope and the expiry of the key it replaces.' } },
      409,
    );
  // A retention lock or pause, refused by the API or by the database backstop behind it.
  if (isProjectHeldError(error)) {
    const { code, message } = error instanceof ProjectHeldError ? error : new ProjectHeldError();
    return c.json({ error: { code, message } }, 409);
  }
  // The member trigger refusing to leave a workspace without an owner, reached outside better-auth.
  if (isWorkspaceNeedsOwnerError(error)) return c.json({ error: { ...WORKSPACE_NEEDS_OWNER } }, 409);
  // A write that raced a workspace deletion request past the checks above it.
  if (isWorkspaceDeletingError(error)) return c.json({ error: { ...WORKSPACE_DELETING } }, 409);
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
    return c.json({ error: { code: 'conflict', message: 'This record already exists.' } }, 409);
  if (error instanceof HTTPException) return c.json({ error: { code: 'invalid_request', message: error.message } }, error.status);
  if (/^(Invalid (time range|cursor|query syntax)|Query exceeds|Unterminated quoted query)/.test(error.message) && !('code' in error))
    return c.json({ error: { code: 'invalid_query', message: error.message } }, 422);
  // deleteAndVerify already logged clickhouse.delete_incomplete or clickhouse.delete_unverified.
  const deleteFailure = deleteFailureResponse(error);
  if (deleteFailure) {
    c.header('Retry-After', deleteFailure.retryAfter);
    return c.json(deleteFailure.body, deleteFailure.status);
  }
  // The same memory pressure on a path that does not go through read(): still retryable, with Retry-After.
  if (isStoreMemoryPressure(error)) return storeOverloaded(c);
  // A mutation created outside Logbird is pending and broke this read, either because ClickHouse cannot apply it on
  // the fly or because its predicate failed when the read applied it: say so (no fallback to plain reads, which could
  // show expired events or double-counted rollups while Logbird's own DELETEs finish).
  if (isPendingMutationBlockingReads(error) || ('code' in error && (await foreignMutationPending(clickhouse).catch(() => false))))
    return storeMaintenanceBlocking(c);
  if ('code' in error || /timeout|budget/i.test(error.message))
    return c.json(
      { error: { code: 'query_unavailable', message: 'Storage query failed or exceeded its budget. Narrow the time range and retry.' } },
      503,
    );
  console.error(JSON.stringify({ level: 'error', event: 'http.error', requestId: c.get('requestId'), name: error.name }));
  return c.json({ error: { code: 'internal_error', message: 'An unexpected error occurred.' } }, 500);
});
app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Route not found.' } }, 404));
setAuthAuditHandler((e) =>
  queueAuditEvent(`ws:${e.organizationId}`, {
    action: e.action,
    actor: { ...e.actor, type: 'user', name: e.actor.name || e.actor.email },
    executor: { type: 'api', id: 'api-server' },
    targets: [e.target],
    changes: e.changes as import('@logbird/database').Prisma.InputJsonValue[],
    context: e.context ? { requestId: e.context.requestId, ip: e.context.ip, userAgent: e.context.userAgent } : undefined,
    occurredAt: new Date().toISOString(),
    description: e.description ?? e.action,
  }),
);
app.on(['GET', 'POST'], '/api/auth/*', async (c) => {
  const authPath = c.req.path.replace(/\/+$/, '');
  if (['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions'].some((path) => authPath === `/api/auth/${path}`))
    return c.json({ error: { code: 'use_owned_session_endpoint', message: 'Use the self-only /api/session or /api/sessions routes.' } }, 409);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  const authBody = ['/api/auth/organization/invite-member', '/api/auth/sign-in/email-otp'].includes(c.req.path)
    ? await c.req.raw
        .clone()
        .json()
        .catch(() => null)
    : null;
  const pendingResend =
    authBody?.resend === true &&
    typeof authBody.email === 'string' &&
    (authBody.organizationId === undefined || typeof authBody.organizationId === 'string') &&
    session
      ? await prisma.invitation.findFirst({
          where: {
            organizationId: authBody.organizationId ?? session.session.activeOrganizationId ?? '',
            email: String(authBody.email).toLowerCase(),
            status: 'pending',
          },
        })
      : null;
  const runAuth = () =>
    authAuditContext.run(
      {
        actor: session?.user,
        requestId: c.get('requestId'),
        ip: clientAddress(c) ?? '',
        userAgent: c.req.header('user-agent') ?? '',
        path: c.req.path,
      },
      async () => {
        const response = await auth.handler(c.req.raw);
        if (!response.ok && c.req.path === '/api/auth/sign-in/email-otp') {
          await recordFailedSignIn(c, authBody?.email, response);
        }
        // Installed better-auth skips organization hooks on resend; audit the successful endpoint result.
        if (response.ok && c.req.path === '/api/auth/organization/invite-member' && session && pendingResend) {
          const invitation = await response.clone().json();
          if (invitation.id === pendingResend.id)
            await queueAuditEvent(`ws:${invitation.organizationId}`, {
              action: 'member.invitation.resent',
              actor: { ...session.user, type: 'user' },
              targets: [{ type: 'invitation', id: invitation.id, name: invitation.email }],
              executor: { type: 'api', id: 'api-server' },
            });
        }
        return response;
      },
    );
  return runAuth();
});
app.get('/livez', (c) => c.json({ status: 'ok' }));
// Every probe answers within READINESS_TIMEOUT_MS and concurrent requests share one pending probe per dependency
// (#171): an unreachable Redis used to leave /readyz hanging, with one more queued PING per request.
const probes = {
  postgres: boundedProbe(() => prisma.$queryRaw`SELECT 1`),
  clickhousePing: boundedProbe(() =>
    clickhouse.ping().then((r) => {
      if (!r.success) throw new Error('Storage unavailable');
    }),
  ),
  clickhouseQuery: boundedProbe(() => clickhouse.query({ query: 'SELECT 1', format: 'JSONEachRow' }).then((r) => r.json())),
  redis: boundedProbe(() => redisPing(connection)),
  audit: boundedProbe(() => auditDrainStatus()),
  repairs: boundedProbe(() => failedRepairStatus()),
  worker: boundedProbe(() => checkWorkerProgress({ redis: connection, prefix: env.BULLMQ_PREFIX, timeoutMs: 1500 })),
};
app.get('/readyz', async (c) => {
  const [postgres, ch, redis, audit, repairs] = await Promise.all([
    isUp(probes.postgres),
    isUp(probes.clickhousePing),
    isUp(probes.redis),
    probes.audit().catch(() => ({ unavailable: true })),
    probes.repairs().catch(() => ({ unavailable: true })),
  ]);
  // Opt-in, for an uptime monitor (#55): a stopped worker must alert somebody, not take this server out of routing.
  const worker =
    c.req.query('require') === 'worker'
      ? await probes.worker().then(
          (report) => report.status,
          () => 'unknown' as const,
        )
      : undefined;
  const ready = postgres && ch && redis && (worker === undefined || worker === 'ok');
  // Non-failing details: a fenced project needs operator attention, not removal of this replica from routing.
  // Unauthenticated: the details carry only a cross-tenant count (no timestamps, never a project id), and `checks`
  // names the dependency that is down, nothing about it.
  return c.json(
    {
      status: ready ? 'ok' : 'degraded',
      checks: { postgres, clickhouse: ch, redis },
      ...(worker ? { worker } : {}),
      audit,
      maintenance: { failedIngestRepairs: repairs },
    },
    ready ? 200 : 503,
  );
});
app.get(
  '/health',
  doc(
    // The summary names the operation (system_postgres_and_clickhouse_readiness) in generated clients: keep it.
    'Postgres and ClickHouse readiness',
    z.object({ status: z.enum(['ok', 'degraded']), postgres: z.boolean(), clickhouse: z.boolean(), redis: z.boolean() }),
    200,
    'none',
  ),
  async (c) => {
    const [postgres, ch, redis] = await Promise.all([isUp(probes.postgres), isUp(probes.clickhouseQuery), isUp(probes.redis)]);
    const ok = postgres && ch && redis;
    return c.json({ status: ok ? 'ok' : 'degraded', postgres, clickhouse: ch, redis }, ok ? 200 : 503);
  },
);
app.use('/api/session/*', sessionMutationOrigin);
app.use('/api/sessions/*', sessionMutationOrigin);
app.use('/api/account/*', sessionMutationOrigin);
app.use('/api/workspace/deletion', sessionMutationOrigin);
app.use('/api/session/sign-out', async (c, next) => {
  await next();
  if (c.res.status === 401) for (const cookie of await clearSessionCookies(c.req.raw.headers)) c.header('Set-Cookie', cookie, { append: true });
});
app.use('/api/*', authorizeMutation);
export const routes = app
  .route('/api', sessionRoutes)
  .route('/api', inviteLinkRoutes)
  .route('/api', invitationRoutes)
  .route('/api', signupModeRoutes)
  .route('/api', lifecycleRoutes)
  .route('/api', usageRoutes)
  .route('/api', setupRoutes)
  .route('/api', dataRoutes)
  .route('/api', workspaceExportRoutes)
  .route('/api', managementRoutes)
  .route('/api', webhookRoutes)
  .route('/api', caseRoutes)
  .route('/api', alertRoutes)
  .route('/api', evidenceRoutes)
  .route('/v1', publicRoutes);
let openApiDocument: ReturnType<typeof generateSpecs> | undefined;
app.get(
  '/openapi.json',
  routeDoc('OpenAPI document', { hide: true }, 'none'),
  // Generated once, then requireProjectAccess's 409 is added to every console project operation (documentProjectAccess).
  async (c) => {
    // A failed build is not cached: the next request tries again.
    if (!openApiDocument)
      openApiDocument = generateSpecs(app, openApiOptions, c)
        .then(documentProjectAccess)
        .catch((error) => {
          openApiDocument = undefined;
          throw error;
        });
    return c.json(await openApiDocument);
  },
);
const openApiOptions: Parameters<typeof generateSpecs>[1] = {
  documentation: {
    info: { title: 'Logbird API', version: '0.7.0' },
    servers: [{ url: env.APP_URL, description: 'This Logbird instance' }],
    components: {
      securitySchemes: {
        session: { type: 'apiKey', in: 'cookie', name: 'better-auth.session_token' },
        ingestKey: { type: 'http', scheme: 'bearer' },
        readKey: { type: 'http', scheme: 'bearer', description: 'A read (`lb_read_…`) or scoped-read key. Scoped keys see only their scope.' },
        viewerToken: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'lbv1',
          description: 'Short-lived viewer token from POST /v1/viewer-tokens (≤ 1 h). Read routes only; sees only its scope.',
        },
      },
    },
  },
};
app.get('/docs', apiReferencePage);
