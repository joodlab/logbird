import { afterEach, expect, it, vi } from 'vitest';

vi.mock('./index', () => ({ prisma: {} }));

import {
  BACKGROUND_RETENTION_CAPABILITY,
  registerServer,
  SERVER_HEARTBEAT_CAPABILITY,
  serversSupportAtFence,
  startServerHeartbeat,
} from './server-heartbeat';

/** An in-memory stand-in: statements are logged in order; `active` answers the retention-run count; `fail` rejects upserts. */
function fakeDb(state: { active?: number; failUpserts?: number; failCounts?: number } = {}) {
  const log: string[] = [];
  const sql = (strings: TemplateStringsArray) => strings.join('?').replace(/\s+/g, ' ').trim();
  const label = (text: string) =>
    text.includes('pg_advisory_xact_lock_shared')
      ? 'lock shared'
      : text.includes('pg_advisory_xact_lock')
        ? 'lock exclusive'
        : text.startsWith('INSERT INTO "ServerHeartbeat"')
          ? 'upsert'
          : text.includes('"instanceId" =')
            ? 'remove'
            : 'prune';
  const client = (scope: string) => ({
    $executeRaw: (strings: TemplateStringsArray, ..._values: unknown[]) => {
      const text = sql(strings);
      if (text.startsWith('INSERT INTO "ServerHeartbeat"') && state.failUpserts) {
        state.failUpserts--;
        return Promise.reject(new Error('database unavailable'));
      }
      log.push(`${scope}:${label(text)}`);
      return Promise.resolve(1);
    },
    $queryRaw: (strings: TemplateStringsArray, ..._values: unknown[]) => {
      const text = sql(strings);
      if (text.includes('"RetentionRun"')) {
        if (state.failCounts) {
          state.failCounts--;
          return Promise.reject(new Error('database unavailable'));
        }
        log.push(`${scope}:count`);
        return Promise.resolve([{ active: state.active ?? 0 }]);
      }
      log.push(`${scope}:support`);
      return Promise.resolve([{ seen: 1, missing: 0 }]);
    },
  });
  const db = {
    ...client('db'),
    $transaction: async <T>(work: (tx: ReturnType<typeof client>) => Promise<T>) => {
      log.push('begin');
      try {
        return await work(client('tx'));
      } finally {
        log.push('end');
      }
    },
  };
  return { db: db as never, log, state };
}
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const HEARTBEAT_ONLY = [SERVER_HEARTBEAT_CAPABILITY];

afterEach(() => vi.restoreAllMocks());

it('registers under the exclusive admission lock, and the fence reads capabilities under the shared one, in one transaction each', async () => {
  const { db, log } = fakeDb();
  await registerServer('i1', '1.0.0', HEARTBEAT_ONLY, db);
  expect(log).toEqual(['begin', 'tx:lock exclusive', 'tx:upsert', 'end']);
  log.length = 0;
  const tx = { $executeRaw: (db as { $executeRaw: unknown }).$executeRaw, $queryRaw: (db as { $queryRaw: unknown }).$queryRaw } as never;
  expect(await serversSupportAtFence(BACKGROUND_RETENTION_CAPABILITY, tx)).toEqual({ capable: true, seen: 1, missing: 0 });
  expect(log).toEqual(['db:lock shared', 'db:support']);
});

it('uses one lock key for registration and the fence reading', async () => {
  const keys: unknown[][] = [];
  const record = {
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('').includes('pg_advisory')) keys.push([strings.join('?').replace(/_shared/, ''), ...values]);
      return Promise.resolve(1);
    },
    $queryRaw: () => Promise.resolve([{ seen: 0, missing: 0 }]),
  };
  await registerServer('i1', '1.0.0', HEARTBEAT_ONLY, { ...record, $transaction: (work: (tx: typeof record) => unknown) => work(record) } as never);
  await serversSupportAtFence(BACKGROUND_RETENTION_CAPABILITY, record as never);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toEqual(keys[1]);
});

it('a supporting server is admitted once registered, without reading retention runs, and beats only afterwards', async () => {
  const { db, log } = fakeDb({ active: 3 });
  const heartbeat = startServerHeartbeat({ version: '1.0.0', db, intervalMs: 5, admissionPollMs: 5 });
  expect(await heartbeat.admitted).toBe(true);
  expect(log).toEqual(['begin', 'tx:lock exclusive', 'tx:upsert', 'end']);
  await tick();
  expect(log).not.toContain('db:count');
  expect(log).toContain('db:upsert');
  expect(log).toContain('db:prune');
  await heartbeat.stop();
  expect(log.at(-1)).toBe('db:remove');
});

it('a supporting server still starts when its registration fails (as before), and the interval beats retry', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { db, log } = fakeDb({ failUpserts: 1 });
  const heartbeat = startServerHeartbeat({ version: '1.0.0', db, intervalMs: 5, admissionPollMs: 5 });
  expect(await heartbeat.admitted).toBe(true);
  expect(error).toHaveBeenCalledWith(JSON.stringify({ level: 'error', event: 'server.heartbeat_failed' }));
  await tick();
  expect(log).toContain('db:upsert');
  await heartbeat.stop();
});

it('a server without background retention is not admitted until it is registered and no run is past its destructive fence', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const { db, log, state } = fakeDb({ active: 2, failUpserts: 2, failCounts: 1 });
  const heartbeat = startServerHeartbeat({ version: '0.9.0', capabilities: HEARTBEAT_ONLY, db, intervalMs: 5, admissionPollMs: 5 });
  let admitted: boolean | undefined;
  void heartbeat.admitted.then((value) => {
    admitted = value;
  });
  await tick(80);
  // Registration was retried until it landed under the lock; the run count is only read after it.
  expect(log.indexOf('tx:upsert')).toBeGreaterThan(-1);
  expect(log.indexOf('db:count')).toBeGreaterThan(log.indexOf('tx:upsert'));
  expect(log.slice(0, log.indexOf('tx:upsert')).filter((entry) => entry.startsWith('db:'))).toEqual([]);
  // Still waiting on the two runs, with its heartbeat kept fresh so no new background run starts.
  expect(admitted).toBeUndefined();
  expect(log).toContain('db:upsert');
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(JSON.stringify({ level: 'warn', event: 'server.admission_waiting', activeRetentionRuns: 2 }));
  state.active = 0;
  expect(await heartbeat.admitted).toBe(true);
  await heartbeat.stop();
});

it('stop ends an admission wait as not admitted and removes the row last', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { db, log } = fakeDb({ active: 1 });
  const heartbeat = startServerHeartbeat({ version: '0.9.0', capabilities: HEARTBEAT_ONLY, db, intervalMs: 60_000, admissionPollMs: 60_000 });
  await tick();
  await heartbeat.stop();
  expect(await heartbeat.admitted).toBe(false);
  expect(log.at(-1)).toBe('db:remove');
  const settled = log.length;
  await tick();
  expect(log).toHaveLength(settled);
});
