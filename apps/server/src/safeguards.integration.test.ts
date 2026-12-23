import { randomUUID } from 'node:crypto';
import { insertEvents, normalizeEvent, read } from '@logbird/clickhouse';
import { SAMPLE_DATA_SOURCE } from '@logbird/contracts';
import { closeProjectLocks, prisma, SERVER_CAPABILITIES } from '@logbird/database';
import { enforceProjectRetention, runBackgroundRetention } from '@logbird/worker/retention';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { clickhouse } from './clickhouse';
import { type EvidenceFixture, evidenceFixture, type Person } from './evidence-fixture';
import { purgeLimit, slowStore } from './slow-store';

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

it(
  'a legal hold keeps every event: no lowering, deletion, sample removal, or hourly, synchronous or raced retention',
  purgeLimit(120_000),
  async () => {
    await f.add({ id: 'sample', source: SAMPLE_DATA_SOURCE });
    const events = [...ALL, 'sample'];
    await place(admin, 'legal_hold');
    await expectNoEarlyDeletion();
    expect(await runBackgroundRetention(f.project)).toBe('held');
    await enforceProjectRetention(f.project);
    expect(await stored()).toEqual(events);
    expect(await (await f.call(admin, '/retention')).json()).toMatchObject({ purgePaused: true });
    // Raising retention deletes nothing and stays possible.
    expect((await f.call(owner, '', 'PATCH', { retentionDays: 180 })).status).toBe(200);
    // An interrupted run would keep reads refused. Under a hold the read model is repaired without deleting.
    await prisma.retentionRun.create({ data: { projectId: f.project, status: 'failed', retentionDays: 90, cutoff: new Date() } });
    expect(await runBackgroundRetention(f.project)).toBe('synchronous');
    expect(await stored()).toEqual(events);
    const from = new Date(Date.now() - 300 * DAY).toISOString();
    const file = await f.download(await f.call(owner, `/export?${new URLSearchParams({ format: 'csv', from, to: new Date().toISOString() })}`));
    expect(file.status).toBe(200);
    expect(file.text).toContain('age-200');
  },
);

it('a hold placed while the hourly run is staging cancels it before any DELETE', purgeLimit(120_000), async () => {
  const result = await runBackgroundRetention(f.project, { betweenFences: async () => void (await place(owner, 'legal_hold')) });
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
  const id = await place(admin, 'legal_hold');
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
  // A second hold keeps the project held after the first is released.
  const other = await place(admin, 'legal_hold');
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
  const id = await place(owner, 'legal_hold');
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
