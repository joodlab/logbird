import { randomUUID } from 'node:crypto';
import { prisma } from './index';

/**
 * Each API server records a heartbeat: its instance id, version and capabilities, every SERVER_HEARTBEAT_INTERVAL_MS.
 *
 * Retention uses background deletes only while every server recently seen declares support. Heartbeat-only servers
 * select the synchronous path until they are replaced. A server from before the heartbeat release is invisible.
 *
 * Startup and the destructive fence are one coordination boundary (#391). A server registers its first heartbeat under
 * the exclusive admission lock, before it serves. The worker reads the capabilities under the shared lock, in the
 * transaction that commits its destructive fence. So a registration is either seen by the fence (which then cancels
 * and runs synchronously) or happens after the fence is committed, where the server sees the run and, when it lacks
 * support, waits for it before serving. Servers released before this ordering do not take the lock: the upgrade and
 * rollback procedure in docs/self-hosting.md still covers them.
 */
export const SERVER_HEARTBEAT_CAPABILITY = 'heartbeat-v1';
export const BACKGROUND_RETENTION_CAPABILITY = 'background-retention-v1';
export const SERVER_CAPABILITIES: readonly string[] = [SERVER_HEARTBEAT_CAPABILITY, BACKGROUND_RETENTION_CAPABILITY];
export const SERVER_HEARTBEAT_INTERVAL_MS = 30_000;
const SERVER_HEARTBEAT_WINDOW_MS = 90_000;
/** Rows not seen for this long are deleted by the next heartbeat of any server. */
export const SERVER_HEARTBEAT_PRUNE_AFTER = '1 day';
/** Advisory lock name, hashed with seed 3 (project locks hash the project id with seeds 0 to 2). */
const SERVER_ADMISSION_LOCK = 'logbird:server-admission';
const SERVER_ADMISSION_POLL_MS = 2000;

type Db = Pick<typeof prisma, '$executeRaw'>;
type Tx = Pick<typeof prisma, '$executeRaw' | '$queryRaw'>;
type AdmissionDb = Tx & { $transaction: <T>(work: (tx: Tx) => Promise<T>) => Promise<T> };

/** Silence never counts as support. */
export async function serversSupport(capability: string, db: Pick<typeof prisma, '$queryRaw'> = prisma) {
  const [row] = await db.$queryRaw<{ seen: number; missing: number }[]>`
    SELECT count(*)::int AS seen, (count(*) FILTER (WHERE NOT (${capability} = ANY("capabilities"))))::int AS missing
    FROM "ServerHeartbeat"
    WHERE "seenAt" > (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(secs => ${SERVER_HEARTBEAT_WINDOW_MS / 1000})`;
  const seen = row?.seen ?? 0;
  const missing = row?.missing ?? 0;
  return { capable: seen > 0 && missing === 0, seen, missing };
}

/**
 * The capability reading for a destructive fence (#391). Call it in the READ COMMITTED transaction that commits the
 * fence: the shared admission lock is held until that commit, so every registration is ordered before this reading or
 * after the commit.
 */
export async function serversSupportAtFence(capability: string, tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${SERVER_ADMISSION_LOCK}, 3))`;
  return serversSupport(capability, tx);
}

/** One upsert, stamped by the database clock (so no instance clock can make a row look fresh or stale). */
export async function recordServerHeartbeat(instanceId: string, version: string, capabilities: readonly string[], db: Db = prisma) {
  await db.$executeRaw`
    INSERT INTO "ServerHeartbeat" ("instanceId", "version", "capabilities", "seenAt")
    VALUES (${instanceId}, ${version}, ${[...capabilities]}::text[], clock_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT ("instanceId") DO UPDATE
      SET "version" = EXCLUDED."version", "capabilities" = EXCLUDED."capabilities", "seenAt" = EXCLUDED."seenAt"`;
}

/** A server's first heartbeat, under the exclusive admission lock (#391). Later beats only refresh the row. */
export async function registerServer(instanceId: string, version: string, capabilities: readonly string[], db: AdmissionDb = prisma) {
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${SERVER_ADMISSION_LOCK}, 3))`;
    await recordServerHeartbeat(instanceId, version, capabilities, tx);
  });
}

/** Retention runs past their destructive fence: `running` (it may become `materializing`) and `materializing`. */
export async function activeDestructiveRetention(db: Pick<typeof prisma, '$queryRaw'> = prisma) {
  const [row] = await db.$queryRaw<{ active: number }[]>`
    SELECT count(*)::int AS active FROM "RetentionRun" WHERE "kind" = 'retention' AND "status" IN ('running', 'materializing')`;
  return row?.active ?? 0;
}

/** Deletes rows not seen for SERVER_HEARTBEAT_PRUNE_AFTER (a crashed or removed server). Indexed on `seenAt`. */
export async function pruneServerHeartbeats(db: Db = prisma) {
  return db.$executeRaw`
    DELETE FROM "ServerHeartbeat" WHERE "seenAt" < (clock_timestamp() AT TIME ZONE 'UTC') - ${SERVER_HEARTBEAT_PRUNE_AFTER}::interval`;
}

/**
 * Registers this server (registerServer), then heartbeats every SERVER_HEARTBEAT_INTERVAL_MS, pruning stale rows each
 * time. A failed beat is logged and retried at the next interval. `stop` ends the beats and removes this server's row,
 * so a cleanly stopped server disappears at once; a crashed one leaves its row to age out and be pruned.
 *
 * Await `admitted` before serving. It resolves true once this server may serve, false if `stop` came first:
 * - With background-retention support it resolves after the first registration attempt. A failed attempt is logged
 *   and the interval beats retry it, as before: until one lands, the worker sees no server and stays synchronous.
 * - Without it, registration is retried until it succeeds, and the server then waits until no retention run is past
 *   its destructive fence. Its heartbeat keeps new background runs from starting meanwhile.
 */
export function startServerHeartbeat({
  version,
  capabilities = SERVER_CAPABILITIES,
  db = prisma,
  intervalMs = SERVER_HEARTBEAT_INTERVAL_MS,
  admissionPollMs = SERVER_ADMISSION_POLL_MS,
}: {
  version: string;
  capabilities?: readonly string[];
  db?: AdmissionDb;
  intervalMs?: number;
  admissionPollMs?: number;
}) {
  const instanceId = randomUUID();
  const supportsBackground = capabilities.includes(BACKGROUND_RETENTION_CAPABILITY);
  let stopped = false;
  // Interval beats do not take the admission lock, so they start only once registration is settled.
  let beating = false;
  let inFlight: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  const pause = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, admissionPollMs);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  const beat = () => {
    if (stopped || inFlight || !beating) return;
    inFlight = (async () => {
      await recordServerHeartbeat(instanceId, version, capabilities, db);
      await pruneServerHeartbeats(db);
    })()
      .catch(() => console.error(JSON.stringify({ level: 'error', event: 'server.heartbeat_failed' })))
      .finally(() => {
        inFlight = undefined;
      });
  };
  const timer = setInterval(beat, intervalMs);
  timer.unref();
  const admitted = (async () => {
    while (!stopped) {
      try {
        await registerServer(instanceId, version, capabilities, db);
        beating = true;
        break;
      } catch {
        console.error(JSON.stringify({ level: 'error', event: 'server.heartbeat_failed' }));
        if (supportsBackground) {
          beating = true;
          break;
        }
        await pause();
      }
    }
    if (supportsBackground) return !stopped;
    let waiting = false;
    while (!stopped) {
      try {
        const active = await activeDestructiveRetention(db);
        if (!active) {
          if (waiting) console.log(JSON.stringify({ level: 'info', event: 'server.admission_granted' }));
          return true;
        }
        if (!waiting) console.warn(JSON.stringify({ level: 'warn', event: 'server.admission_waiting', activeRetentionRuns: active }));
        waiting = true;
      } catch {
        console.error(JSON.stringify({ level: 'error', event: 'server.admission_check_failed' }));
      }
      await pause();
    }
    return false;
  })();
  return {
    instanceId,
    admitted,
    async stop() {
      stopped = true;
      clearInterval(timer);
      wake?.();
      // A registration or beat still in flight must not re-insert the row after it was removed.
      await admitted;
      await inFlight;
      await db.$executeRaw`DELETE FROM "ServerHeartbeat" WHERE "instanceId" = ${instanceId}`.catch(() =>
        console.error(JSON.stringify({ level: 'error', event: 'server.heartbeat_remove_failed' })),
      );
    },
  };
}
