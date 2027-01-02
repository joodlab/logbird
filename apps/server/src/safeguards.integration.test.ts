import { randomUUID } from 'node:crypto';
import { insertEvents, normalizeEvent, read } from '@logbird/clickhouse';
import { EVENT_STORAGE_LIMIT_DAYS, SAMPLE_DATA_SOURCE } from '@logbird/contracts';
import { closeProjectLocks, prisma, SERVER_CAPABILITIES, withProjectLock } from '@logbird/database';
import { enforceProjectRetention, runBackgroundRetention } from '@logbird/worker/retention';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { clickhouse, purgeProjectEvents } from './clickhouse';
import { beginDestructiveMaintenance } from './destructive-maintenance';
import { type EvidenceFixture, evidenceFixture, type Person } from './evidence-fixture';
import { purgeLimit, slowStore } from './slow-store';

// Eight cases sign in three people each, with two auth requests per person.
vi.hoisted(() => {
  process.env.AUTH_RATE_LIMIT_PER_MINUTE = '10000';
});

const DAY = 86_400_000;
let f: EvidenceFixture;
let owner: Person;
let second: Person;
let admin: Person;
// Background retention runs only while a capable API server is seen (#296).
const instanceId = `qa-safeguards-${randomUUID()}`;
beforeAll(async () => {
  const seen = { capabilities: [...SERVER_CAPABILITIES], seenAt: new Date(Date.now() + 3_600_000) };
  await prisma.serverHeartbeat.create({ data: { instanceId, ...seen } });
});
beforeEach(async () => {
  f = await evidenceFixture(['owner', 'owner', 'admin']);
  [owner, second, admin] = f.people as [Person, Person, Person];
  const rows = [1, 100, 200].map((age) => {
    const at = new Date(Date.now() - age * DAY);
    const event = normalizeEvent(
      { id: `age-${age}`, action: 'booking.created', occurredAt: at.toISOString() },
      { projectId: f.project, receivedAt: at },
    );
    if (!event.ok) throw new Error(event.reason);
    return event.row;
  });
  await insertEvents(clickhouse, rows);
}, 60_000);
afterEach(() => f.cleanup(), slowStore(120_000));
afterAll(async () => {
  await prisma.serverHeartbeat.deleteMany({ where: { instanceId } });
  await closeProjectLocks();
});

const stored = async () =>
  (await read<{ id: string }>(clickhouse, 'SELECT event_id id FROM events WHERE project_id={p:String} ORDER BY event_id', { p: f.project })).map(
    (row) => row.id,
  );
const place = async (person: Person, kind: string) => {
  const response = await f.call(person, '/safeguards', 'POST', { kind, reason: 'Matter 2291' });
  expect(response.status).toBe(201);
  return (await response.json()).id as string;
};
const outcome = async (response: Response) => [response.status, (await response.json()).error.code];
const HELD = [409, 'project_held'];
const ALL = ['age-1', 'age-100', 'age-200'];
const lower = () => f.call(owner, '', 'PATCH', { retentionDays: 30, confirm: f.project });

/** Every console path that deletes events early. */
async function expectNoEarlyDeletion() {
  expect(await outcome(await lower())).toEqual(HELD);
  expect(await outcome(await f.call(owner, `?confirm=${f.project}`, 'DELETE'))).toEqual(HELD);
  expect(await outcome(await f.call(owner, '/sample-data', 'DELETE'))).toEqual(HELD);
}

it('a retention pause stops lowering, deletion, sample removal, or hourly, synchronous or raced retention', purgeLimit(120_000), async () => {
  await f.add({ id: 'sample', source: SAMPLE_DATA_SOURCE });
  const events = [...ALL, 'sample'];
  await place(admin, 'retention_pause');
  await expectNoEarlyDeletion();
  expect(await runBackgroundRetention(f.project)).toBe('paused');
  await enforceProjectRetention(f.project);
  expect(await stored()).toEqual(events);
  expect(await (await f.call(admin, '/retention')).json()).toMatchObject({ purgePaused: true, storageLimitDays: 3650 });
  // Raising retention deletes nothing and stays possible.
  expect((await f.call(owner, '', 'PATCH', { retentionDays: 180 })).status).toBe(200);
  // An interrupted run would keep reads refused. Under a pause the read model is repaired without deleting.
  await prisma.retentionRun.create({ data: { projectId: f.project, status: 'failed', retentionDays: 90, cutoff: new Date() } });
  expect(await runBackgroundRetention(f.project)).toBe('synchronous');
  expect(await stored()).toEqual(events);
  const from = new Date(Date.now() - 300 * DAY).toISOString();
  const file = await f.download(await f.call(owner, `/export?${new URLSearchParams({ format: 'csv', from, to: new Date().toISOString() })}`));
  expect(file.status).toBe(200);
  expect(file.text).toContain('age-200');
});

it('a pause placed while the hourly run is staging cancels it before any DELETE', purgeLimit(120_000), async () => {
  const result = await runBackgroundRetention(f.project, { betweenFences: async () => void (await place(owner, 'retention_pause')) });
  expect(result).toBe('canceled');
  expect(await stored()).toEqual(ALL);
});

it('a retention lock stops early deletion but not expiry under the policy in force', purgeLimit(120_000), async () => {
  await place(owner, 'retention_lock');
  await expectNoEarlyDeletion();
  expect(await stored()).toEqual(ALL);
  await enforceProjectRetention(f.project);
  expect(await stored()).toEqual(['age-1']);
});

it('releasing takes two owners, the first still an owner; then deletion works as before', purgeLimit(180_000), async () => {
  const id = await place(admin, 'retention_pause');
  const release = (person: Person, step: string, method = 'POST') => f.call(person, `/safeguards/${id}/${step}`, method);
  expect(await outcome(await release(admin, 'release-request'))).toEqual([403, 'forbidden']);
  expect(await outcome(await release(owner, 'release'))).toEqual([409, 'release_not_requested']);
  expect((await release(owner, 'release-request')).status).toBe(200);
  expect(await outcome(await release(owner, 'release'))).toEqual([403, 'second_person_required']);
  expect(await outcome(await release(second, 'release-request'))).toEqual([409, 'release_already_requested']);
  const requester = { organizationId: f.org, userId: owner.id };
  await prisma.member.updateMany({ where: requester, data: { role: 'admin' } });
  expect(await outcome(await release(second, 'release'))).toEqual([409, 'release_request_stale']);
  await prisma.member.updateMany({ where: requester, data: { role: 'owner' } });
  // A second pause keeps the project held after the first is released.
  const other = await place(admin, 'retention_pause');
  expect((await release(second, 'release')).status).toBe(200);
  expect(await outcome(await release(second, 'release'))).toEqual([409, 'safeguard_released']);
  expect(await outcome(await lower())).toEqual(HELD);
  expect((await f.call(second, `/safeguards/${other}/release-request`, 'POST')).status).toBe(200);
  expect((await f.call(second, `/safeguards/${other}/release-request`, 'DELETE')).status).toBe(200);
  expect(await outcome(await f.call(owner, `/safeguards/${other}/release`, 'POST'))).toEqual([409, 'release_not_requested']);
  expect((await f.call(second, `/safeguards/${other}/release-request`, 'POST')).status).toBe(200);
  expect((await f.call(owner, `/safeguards/${other}/release`, 'POST')).status).toBe(200);
  expect(await f.audited()).toEqual(
    expect.arrayContaining(['placed', 'release_requested', 'release_withdrawn', 'released'].map((change) => `project.safeguard.${change}`)),
  );
  expect((await lower()).status).toBe(200);
  expect(await stored()).toEqual(['age-1']);
  expect((await f.call(owner, `?confirm=${f.project}`, 'DELETE')).status).toBe(204);
});

it('the database refuses what code without these checks would do', async () => {
  const id = await place(owner, 'retention_pause');
  const update = (data: object) => prisma.project.update({ where: { id: f.project }, data });
  await expect(update({ retentionDays: 30 })).rejects.toThrow(/logbird_project_safeguard/);
  // Every destructive path writes this before its first ClickHouse DELETE.
  await expect(update({ exportDeleteStartedAt: new Date() })).rejects.toThrow(/logbird_project_safeguard/);
  await expect(prisma.project.delete({ where: { id: f.project } })).rejects.toThrow(/logbird_project_safeguard/);
  await expect(prisma.organization.delete({ where: { id: f.org } })).rejects.toThrow(/logbird_project_safeguard/);
  const oneOwner = { releasedAt: new Date(), releasedById: owner.id, releaseRequestedById: owner.id };
  await expect(prisma.projectSafeguard.update({ where: { id }, data: oneOwner })).rejects.toThrow();
  expect(await stored()).toEqual(ALL);
});

/** How every release since 0.1.0 deletes a project's events, or its samples: no safeguard check, then the fence, then DELETEs. */
const legacyDelete = () =>
  withProjectLock(f.project, async () => {
    await beginDestructiveMaintenance(f.project);
    await purgeProjectEvents(f.project);
  });

it('a server from before safeguards deletes nothing from a locked project, and retention still runs', purgeLimit(120_000), async () => {
  await place(owner, 'retention_lock');
  await expect(legacyDelete()).rejects.toThrow(/logbird_project_safeguard/);
  // A run some other transaction started does not make the deletion look like retention.
  const other = { projectId: f.project, retentionDays: 90, cutoff: new Date(), status: 'running', startedAt: new Date(0), heartbeatAt: new Date() };
  const { id } = await prisma.retentionRun.create({ data: other });
  await expect(legacyDelete()).rejects.toThrow(/logbird_project_safeguard/);
  await prisma.retentionRun.delete({ where: { id } });
  expect(await stored()).toEqual(ALL);
  expect((await prisma.project.findUniqueOrThrow({ where: { id: f.project } })).exportDeleteStartedAt).toBeNull();
  // The hourly path, whose DELETEs ClickHouse finishes in the background.
  expect(await runBackgroundRetention(f.project)).toBe('materializing');
  expect(await stored()).toEqual(['age-1']);
});

it('is not placed over a deletion already under way, and stops that deletion from being retried', async () => {
  // An interrupted deletion leaves its fence until ClickHouse is known to have finished.
  await prisma.project.update({ where: { id: f.project }, data: { exportDeleteStartedAt: new Date() } });
  for (const kind of ['retention_lock', 'retention_pause']) {
    const refused = await f.call(owner, '/safeguards', 'POST', { kind, reason: 'Matter 2291' });
    expect(refused.headers.get('Retry-After')).toBe('60');
    expect(await outcome(refused)).toEqual([409, 'deletion_in_progress']);
  }
  expect(await prisma.projectSafeguard.count({ where: { projectId: f.project } })).toBe(0);
  await prisma.project.update({ where: { id: f.project }, data: { exportDeleteStartedAt: null } });
  await place(owner, 'retention_lock');
  await expect(legacyDelete()).rejects.toThrow(/logbird_project_safeguard/);
  expect(await stored()).toEqual(ALL);
});

it('a pause does not outlast the storage limit, and the API says when that is', purgeLimit(120_000), async () => {
  const received = (age: number) => {
    const at = new Date(Date.now() - age * DAY);
    const event = normalizeEvent(
      { id: `old-${age}`, action: 'booking.created', occurredAt: at.toISOString() },
      { projectId: f.project, receivedAt: at },
    );
    if (!event.ok) throw new Error(event.reason);
    return { at, row: event.row };
  };
  const kept = received(EVENT_STORAGE_LIMIT_DAYS - 40);
  const placed = await f.call(owner, '/safeguards', 'POST', { kind: 'retention_pause', reason: 'Matter 2291' });
  expect(await placed.json()).toMatchObject({ kind: 'retention_pause', storageLimitDays: EVENT_STORAGE_LIMIT_DAYS });
  await insertEvents(clickhouse, [kept.row]);
  expect(await (await f.call(admin, '/retention')).json()).toMatchObject({
    purgePaused: true,
    storageExpiryFrom: new Date(kept.at.getTime() + EVENT_STORAGE_LIMIT_DAYS * DAY).toISOString(),
  });
  await insertEvents(clickhouse, [received(EVENT_STORAGE_LIMIT_DAYS + 40).row]);
  // ClickHouse applies the TTL when it merges; ask for that merge in the one old partition only.
  const partitions = await read<{ id: string }>(
    clickhouse,
    'SELECT DISTINCT _partition_id id FROM events WHERE project_id={p:String} AND timestamp < now() - INTERVAL 3600 DAY',
    { p: f.project },
  );
  for (const { id } of partitions) await clickhouse.command({ query: `OPTIMIZE TABLE events PARTITION ID '${id}' FINAL` });
  expect(await stored()).toEqual([...ALL, `old-${EVENT_STORAGE_LIMIT_DAYS - 40}`]);
});
