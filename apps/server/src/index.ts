import { serve } from '@hono/node-server';
import { assertSupportedClickHouse } from '@logbird/clickhouse';
import { closeProjectLocks, prisma, startServerHeartbeat } from '@logbird/database';
import { closeRetentionQueue } from '@logbird/worker/queue';
import manifest from '../package.json' with { type: 'json' };
import { app, httpMetrics } from './app';
import { backfillAuthEmailHashes, flushFailedSignIns } from './auth-failures';
import { clickhouse, maintenanceClickhouse, queryClickhouse } from './clickhouse';
import { startDestructiveMaintenanceReconciler } from './destructive-maintenance';
import { env } from './env';
import { loadGeoIp } from './event-enrichment';
import { drainExportAudits } from './export-stream';
import { ingest } from './ingest';
import { serveMetrics } from './metrics';
import { startAuditDrainer } from './outbox-delivery';
import { rateLimitStore } from './rate-limit';
import { requestCounts, warnAboutUnconfiguredPlans } from './usage-metering';
import { startWorkspaceDeletionRunner } from './workspace-deletion';

// Before accepting requests: an unsupported ClickHouse fails here, naming its version, not on the first read (#268).
await assertSupportedClickHouse(clickhouse);
try {
  const schema = await clickhouse.query({
    query:
      'SELECT changes_before_kind, changes_after_kind, changes_record_type, changes_record_id, changes_record_version, changes_commit_state, changes_commit_id, client_browser, client_browser_version, client_os, client_os_version, client_device, geo_country, geo_region, geo_city FROM events LIMIT 0',
    format: 'JSONEachRow',
  });
  await schema.json();
} catch (cause) {
  throw new Error(
    'Cannot read the ClickHouse change kind, change attribution and event enrichment columns. Ensure ClickHouse is reachable and run the Logbird migrate step before starting the API.',
    {
      cause,
    },
  );
}

if (env.METRICS_PORT === env.PORT) throw new Error('METRICS_PORT must differ from PORT: metrics are served without authentication.');

await loadGeoIp(env.GEOIP_DATABASE_PATH);

// Declares what this server supports; the worker runs background retention only while every server seen does (#296).
// Registered before serving, in order with the worker's destructive fence (#391).
const heartbeat = startServerHeartbeat({ version: manifest.version });
if (!(await heartbeat.admitted)) throw new Error('The API server was stopped before it was admitted to serve.');

await warnAboutUnconfiguredPlans();

const server = serve({ fetch: app.fetch, port: env.PORT }, () =>
  console.log(JSON.stringify({ level: 'info', event: 'server.ready', port: env.PORT })),
);
// Keep idle keep-alive sockets open longer than any proxy in front of us (the console's Nitro proxy, Caddy, load balancers
// typically 60 s). With Node's 5 s default, a proxy can reuse a socket at the moment Node closes it and the user gets an
// ECONNRESET → 500/502. headersTimeout must stay above keepAliveTimeout.
if ('keepAliveTimeout' in server) {
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
}
const metricsServer =
  httpMetrics && env.METRICS_PORT !== undefined ? serveMetrics(httpMetrics.text, { port: env.METRICS_PORT, hostname: env.METRICS_HOST }) : undefined;
const auditDrainer = startAuditDrainer(ingest, async () => {
  await backfillAuthEmailHashes(env.BETTER_AUTH_SECRET);
  await flushFailedSignIns();
});
const maintenanceReconciler = startDestructiveMaintenanceReconciler();
const workspaceDeletions = startWorkspaceDeletionRunner();
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  metricsServer?.close();
  const drained = Promise.all([auditDrainer.stop(), maintenanceReconciler.stop(), workspaceDeletions.stop()]);
  const deadline = setTimeout(() => {
    if ('closeAllConnections' in server) server.closeAllConnections();
    process.exit(1);
  }, 30_000);
  deadline.unref();
  server.close(async () => {
    await drained;
    await heartbeat.stop();
    await drainExportAudits();
    await requestCounts.flush();
    const results = await Promise.allSettled([
      closeRetentionQueue(),
      closeProjectLocks(),
      rateLimitStore.quit(),
      clickhouse.close(),
      maintenanceClickhouse.close(),
      queryClickhouse?.close(),
      prisma.$disconnect(),
    ]);
    if (results.some((r) => r.status === 'rejected')) process.exitCode = 1;
    clearTimeout(deadline);
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
