import { randomUUID } from 'node:crypto';
import { insertEvents, read } from '@logbird/clickhouse';
import { apiErrorSchema, quotaExceededDetailsSchema, type WorkspaceUsage, workspaceUsageSchema } from '@logbird/contracts';
import {
  addRequestCounts,
  admitQuery,
  databaseClock,
  eventUsage,
  lockEventQuota,
  monthStart,
  nextMonth,
  prisma,
  purgeIngestReceipts,
  type RequestCounts,
  withIngestReceiptGate,
} from '@logbird/database';
import { recoverProjectIngest } from '@logbird/worker/ingest-recovery';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { app } from './app';
import { clickhouse } from './clickhouse';
import { type ImmutableFixture, immutableFixture } from './immutable-fixture';
import { ingest } from './ingest';
import { generateApiKey } from './keys';
import { createRequestCounts, requestCounts, withEventQuota } from './usage-metering';
import { workspaceUsage } from './usage-routes';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let f: ImmutableFixture;
beforeEach(async () => {
  f = await immutableFixture('qa-usage');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.cleanup();
});

const event = (id: string) => ({ id, action: 'booking.updated', actor: { id: 'agent-7' } });
const batch = (prefix: string, size: number) => Array.from({ length: size }, (_, index) => event(`${prefix}-${index}`));
const counted = async (org = f.org) => eventUsage(org, monthStart(await databaseClock()));
const limit = (monthlyEvents: number | null, monthlyQueries: number | null = null, organizationId = f.org) => {
  const data = { monthlyEvents, monthlyQueries, updatedAt: new Date() };
  return prisma.workspaceLimit.upsert({ where: { organizationId }, create: { organizationId, ...data }, update: data });
};
const refusal = async (response: Response) => {
  const { error } = apiErrorSchema.parse(await response.json());
  return { status: response.status, code: error.code, retryAfter: Number(response.headers.get('retry-after')), details: error.details };
};
async function readKey(projectId = f.project) {
  const key = generateApiKey('read');
  await prisma.apiKey.create({ data: { projectId, name: 'QA read', kind: 'read', hash: key.hash, prefix: key.prefix } });
  return (path: string) => app.request(path, { headers: { Authorization: `Bearer ${key.secret}` } });
}

it('counts a stored event once, whatever is sent again, and agrees with ClickHouse per UTC day', async () => {
  const first = batch('a', 40);
  // The same batch reaches two replicas at once; one of them may have to retry.
  const racing = await Promise.all([f.post(first, 0), f.post(first, 1)]);
  expect(racing.map((response) => response.status).every((status) => status === 202 || status === 503)).toBe(true);
  expect((await f.post(first)).status).toBe(202);
  // Duplicates inside a request, a conflicting id and an invalid event add nothing.
  const mixed = await f.post([event('b-0'), event('b-0'), { ...event('a-0'), action: 'other' }, { id: 'no-action' }]);
  expect(await mixed.json()).toMatchObject({ accepted: 2, rejected: [{ code: 'invalid_event' }, { code: 'duplicate_id_conflict' }] });
  // Past the receipt window the stored event itself answers the retry.
  await prisma.ingestReceipt.updateMany({ where: { projectId: f.project }, data: { confirmedAt: new Date(0) } });
  await purgeIngestReceipts(f.project);
  expect((await f.post(first)).status).toBe(202);

  expect(await counted()).toEqual({ confirmed: 41, unsettled: 0 });
  const stored = await read<{ day: string; events: string }>(
    clickhouse,
    "SELECT toString(toDate(received_at, 'UTC')) AS day, toString(count()) AS events FROM events WHERE project_id={p:String} GROUP BY day ORDER BY day",
    { p: f.project },
  );
  const [project] = (await workspaceUsage(f.org)).projects;
  expect(project?.days).toEqual(stored.map((row) => ({ day: row.day, events: Number(row.events) })));
});

it('counts a crashed write when recovery finds it stored, and never one it does not find', async () => {
  const stored = await f.pending(event('stored'), { expired: true });
  await f.pending(event('missing'), { expired: true });
  await insertEvents(clickhouse, [stored]);
  // Unresolved: neither usage nor nothing.
  expect(await counted()).toEqual({ confirmed: 0, unsettled: 2 });
  // The flush throttle is shared by the process, so recovery may defer once.
  await vi.waitFor(
    async () => {
      await recoverProjectIngest(clickhouse, f.project);
      expect((await counted()).confirmed).toBe(1);
    },
    { timeout: 45_000, interval: 1000 },
  );
  await recoverProjectIngest(clickhouse, f.project);
  expect(await counted()).toEqual({ confirmed: 1, unsettled: 1 });
  // The client's retry stores the missing event: one more, not two.
  expect((await f.post(event('missing'))).status).toBe(202);
  expect((await f.post(event('stored'))).status).toBe(202);
  expect(await counted()).toEqual({ confirmed: 2, unsettled: 0 });
  expect(await f.count()).toBe(2);
});

it('does not count a claim that turns out to belong to an event an earlier receipt stored', async () => {
  expect((await f.post(event('early'))).status).toBe(202);
  await purgeIngestReceipts(f.project);
  // A request paused between its lookup and its claim, then recovered: the receipt adopts the stored receive time.
  await f.pending(event('early'), { expired: true });
  await vi.waitFor(
    async () => {
      await recoverProjectIngest(clickhouse, f.project);
      expect((await counted()).unsettled).toBe(0);
    },
    { timeout: 45_000, interval: 1000 },
  );
  expect(await counted()).toEqual({ confirmed: 1, unsettled: 0 });
});

it("does not count or limit Logbird's own audit stream", async () => {
  await limit(0);
  expect(await ingest(`ws:${f.org}`, { id: 'audit', action: 'project.updated' })).toMatchObject({ accepted: 1 });
  expect(await counted()).toEqual({ confirmed: 0, unsettled: 0 });
  await clickhouse.command({ query: 'DELETE FROM events WHERE project_id={p:String}', query_params: { p: `ws:${f.org}` } });
});

it('stops racing batches of two replicas and two projects exactly at the limit, and refuses before storing', async () => {
  const other = `${f.project}-b`;
  await prisma.project.create({ data: { id: other, organizationId: f.org, name: 'QA B', slug: other } });
  const key = generateApiKey('ingest');
  await prisma.apiKey.create({ data: { projectId: other, name: 'QA B', kind: 'ingest', hash: key.hash, prefix: key.prefix } });
  const toOther = (body: unknown) =>
    app.request('/v1/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.secret}` },
      body: JSON.stringify(body),
    });
  await limit(25);
  const responses = await Promise.all(
    Array.from({ length: 12 }, (_, index) => (index % 2 ? toOther(batch(`r${index}`, 5)) : f.post(batch(`r${index}`, 5), index % 4 ? 1 : 0))),
  );
  const accepted = responses.flatMap((response, index) => (response.status === 202 ? [index] : []));
  expect(accepted).toHaveLength(5);
  const refused = await Promise.all(responses.filter((response) => response.status !== 202).map(refusal));
  for (const answer of refused) {
    expect(answer).toMatchObject({ status: 429, code: 'quota_exceeded' });
    expect(quotaExceededDetailsSchema.parse(answer.details)).toMatchObject({ metric: 'events', limit: 25, requested: 5 });
    expect(answer.retryAfter).toBeGreaterThan(0);
    expect(answer.retryAfter).toBeLessThanOrEqual(3600);
  }
  expect(await counted()).toEqual({ confirmed: 25, unsettled: 0 });
  const [stored] = await read<{ n: string }>(clickhouse, 'SELECT toString(count()) AS n FROM events WHERE project_id IN {ids:Array(String)}', {
    ids: [f.project, other],
  });
  expect(Number(stored?.n)).toBe(25);

  // An acknowledged batch stays acknowledged at the limit; a new event does not get in, and raising the limit admits it.
  const winner = accepted[0] ?? 0;
  expect((await (winner % 2 ? toOther : f.post)(batch(`r${winner}`, 5))).status).toBe(202);
  expect((await f.post(event('late'))).status).toBe(429);
  await limit(26);
  expect((await f.post(event('late'))).status).toBe(202);
  expect((await f.post(event('later'))).status).toBe(429);
  await prisma.workspaceLimit.delete({ where: { organizationId: f.org } });
  expect((await f.post(event('later'))).status).toBe(202);

  const usage = await workspaceUsage(f.org);
  expect(usage.events).toEqual({ value: 27, basis: 'measured' });
  // Seven refused batches of five, then two single events.
  expect(usage.refused.events).toEqual({ value: 37, basis: 'at_least' });
  await clickhouse.command({ query: 'DELETE FROM events WHERE project_id={p:String}', query_params: { p: other } });
});

it('holds room for events whose write is unresolved, and asks for a short wait when only they take it', async () => {
  await limit(2);
  await f.pending(event('unresolved'));
  const answer = await refusal(await f.post(batch('n', 2)));
  expect(answer).toMatchObject({ status: 429, code: 'quota_exceeded', retryAfter: 5, details: { used: 1, requested: 2 } });
  expect((await f.post(event('fits'))).status).toBe(202);
});

it('refuses as retryable, without storing, while the limit cannot be checked', async () => {
  await limit(10);
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => undefined;
  const locked = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const holder = prisma.$transaction(
    async (tx) => {
      await lockEventQuota(tx, f.org);
      entered();
      await held;
    },
    { timeout: 30_000 },
  );
  await locked;
  try {
    expect(await refusal(await f.post(event('blocked')))).toMatchObject({ status: 503, code: 'ingest_unavailable' });
  } finally {
    release();
    await holder;
  }
  expect(await f.count()).toBe(0);
  expect(await counted()).toEqual({ confirmed: 0, unsettled: 0 });
  expect((await f.post(event('blocked'))).status).toBe(202);
});

it('refuses at a spent limit without waiting for the claims of others or writing a receipt, and still answers retries', async () => {
  await limit(3);
  expect((await f.post(batch('a', 3))).status).toBe(202);
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => undefined;
  const locked = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const holder = prisma.$transaction(
    async (tx) => {
      await lockEventQuota(tx, f.org);
      entered();
      await held;
    },
    { timeout: 30_000 },
  );
  await locked;
  try {
    // A claim would wait for this lock and answer 503.
    expect(await refusal(await f.post([event('a-0'), ...batch('b', 2)]))).toMatchObject({
      status: 429,
      code: 'quota_exceeded',
      details: { metric: 'events', limit: 3, used: 3, requested: 2 },
    });
  } finally {
    release();
    await holder;
  }
  expect(await prisma.ingestReceipt.count({ where: { projectId: f.project } })).toBe(3);
  expect((await f.post(batch('a', 3))).status).toBe(202);
  expect((await workspaceUsage(f.org)).refused.events.value).toBe(2);
});

it('keeps the sample data it has when the month has no room for new samples', async () => {
  await f.authorize();
  expect((await f.post({ id: 'old-sample', action: 'sample.old', source: 'logbird-sample' })).status).toBe(202);
  await limit(2000);
  const load = () => f.management(`/api/projects/${f.project}/sample-data`, 'POST');
  expect(await refusal(await load())).toMatchObject({
    status: 429,
    code: 'quota_exceeded',
    details: { metric: 'events', limit: 2000, used: 1, requested: 2000 },
  });
  expect(await f.count()).toBe(1);
  expect((await workspaceUsage(f.org)).refused.events.value).toBe(2000);
  await limit(2001);
  expect((await load()).status).toBe(200);
  expect(await counted()).toEqual({ confirmed: 2001, unsettled: 0 });
  expect(await f.count()).toBe(2000);
});

it('does not refuse a request at a spent limit when another one stored the same events after it looked', async () => {
  await limit(3);
  expect((await f.post(batch('a', 3))).status).toBe(202);
  const claim = vi.fn(async () => ({ result: 'claimed', added: 0 }));
  const admit = (ids: string[]) =>
    withIngestReceiptGate(f.project, 'shared', async (tx) => withEventQuota(tx, f.org, f.project, await databaseClock(tx), claim, ids));
  await expect(admit(['a-0', 'a-1'])).resolves.toBe('claimed');
  expect(claim).toHaveBeenCalledOnce();
  await expect(admit(['new'])).rejects.toMatchObject({ code: 'quota_exceeded' });
  expect(claim).toHaveBeenCalledOnce();
});

it('admits exactly the limited number of racing queries across keys and console, per workspace', async () => {
  const neighbor = await immutableFixture('qa-usage-neighbor');
  try {
    const get = await readKey();
    const neighborGet = await readKey(neighbor.project);
    await limit(null, 6);
    const responses = await Promise.all(Array.from({ length: 15 }, () => get('/v1/events')));
    expect(responses.filter((response) => response.status === 200)).toHaveLength(6);
    const denied = responses.find((response) => response.status === 429);
    expect(denied && (await refusal(denied))).toMatchObject({ code: 'quota_exceeded', details: { metric: 'queries', limit: 6 } });
    await f.authorize();
    expect((await f.management(`/api/projects/${f.project}/overview?from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z`)).status).toBe(429);
    // Settings are not queries, and the neighbour has its own month.
    expect((await f.management(`/api/projects/${f.project}`)).status).toBe(200);
    expect((await neighborGet('/v1/events')).status).toBe(200);
    expect((await workspaceUsage(f.org)).queries).toEqual({ value: 6, basis: 'at_least' });
    expect((await workspaceUsage(f.org)).refused.queries).toEqual({ value: 10, basis: 'at_least' });
    expect((await workspaceUsage(neighbor.org)).queries).toEqual({ value: 1, basis: 'at_least' });
    expect((await workspaceUsage(neighbor.org)).limits?.queries).toEqual({ limit: null, remaining: null, source: 'none' });
  } finally {
    await neighbor.cleanup();
  }
});

it('ignores plans while they are off: same answer, no limit, even with one assigned', async () => {
  await f.authorize();
  await f.post(event('a'));
  const get = async () => (await f.management('/api/workspace/usage')).json();
  const before = await get();
  expect(before).not.toHaveProperty('plan');
  const assigned = vi.spyOn(prisma.workspacePlan, 'findUnique');
  await prisma.workspacePlan.create({ data: { organizationId: f.org, planId: 'qa-small', updatedAt: new Date() } });
  expect(await get()).toEqual(before);
  expect((await f.post(batch('b', 5))).status).toBe(202);
  expect(assigned).not.toHaveBeenCalled();
});

const QUERIES: RequestCounts = { queries: 0, refusedQueries: 0, refusedEvents: 0, rateLimitedRequests: 0 };
const requestMonths = async (organizationId = f.org) =>
  (await prisma.workspaceRequestMonth.findMany({ where: { organizationId }, orderBy: { month: 'asc' } })).map((row) => [
    row.month,
    Number(row.queries),
  ]);

it('counts the queries made before a limit was set toward it', async () => {
  const get = await readKey();
  const otherServer = createRequestCounts({ intervalMs: 60_000 });
  otherServer.add(f.org, { queries: 3 });
  for (let index = 0; index < 4; index++) expect((await get('/v1/events')).status).toBe(200);
  await limit(null, 6);
  // Four are still in this server's memory: only two more fit.
  const racing = await Promise.all(Array.from({ length: 8 }, () => get('/v1/events')));
  expect(racing.filter((response) => response.status === 200)).toHaveLength(2);
  expect((await workspaceUsage(f.org)).queries.value).toBe(6);
  // What another server had not written yet cannot be known. It is added when it arrives, and nothing more gets in.
  await otherServer.flush();
  expect(await workspaceUsage(f.org)).toMatchObject({ queries: { value: 9 }, limits: { queries: { limit: 6, remaining: 0 } } });
  expect((await get('/v1/events')).status).toBe(429);
  // Earlier queries that cannot be written leave the limit unchecked: refused as retryable, not admitted.
  await limit(null, 100);
  vi.spyOn(requestCounts, 'settleQueries').mockResolvedValueOnce(false);
  expect(await refusal(await get('/v1/events'))).toMatchObject({ status: 503, code: 'usage_unavailable' });
  expect((await get('/v1/events')).status).toBe(200);
});

it('keeps counts of last month out of this month and its limit, when they are written late', async () => {
  const current = monthStart(await databaseClock());
  const previous = monthStart(new Date(current.getTime() - 1));
  let outage = true;
  const counts = createRequestCounts({
    intervalMs: 60_000,
    write: (...args) => (outage ? Promise.reject(new Error('QA outage')) : addRequestCounts(...args)),
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ['Date'], now: current.getTime() - 1000 });
  try {
    counts.add(f.org, { queries: 5 });
    await counts.flush();
    vi.setSystemTime(current.getTime() + 1000);
    counts.add(f.org, { queries: 1 });
    await counts.flush();
  } finally {
    vi.useRealTimers();
  }
  outage = false;
  await counts.flush();
  expect(await requestMonths()).toEqual([
    [previous, 5],
    [current, 1],
  ]);
  expect((await admitQuery(f.org, 2)).admitted).toBe(true);
  expect((await admitQuery(f.org, 2)).admitted).toBe(false);
});

it('does not count twice when the answer to a commit is lost', async () => {
  const month = monthStart(await databaseClock());
  const transaction = prisma.$transaction.bind(prisma) as (work: unknown) => Promise<unknown>;
  vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (work: unknown) => {
    await transaction(work);
    throw new Error('QA connection lost');
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const counts = createRequestCounts({ intervalMs: 60_000 });
  counts.add(f.org, { queries: 2 }, month);
  await counts.flush();
  await counts.flush();
  expect(await requestMonths()).toEqual([[month, 2]]);
});

it('drops the counts of a workspace that is gone, and never brings it back', async () => {
  const month = monthStart(await databaseClock());
  const gone = randomUUID();
  await prisma.organization.create({ data: { id: gone, slug: gone, name: 'QA gone', createdAt: new Date() } });
  const counts = createRequestCounts({ intervalMs: 60_000 });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  counts.add(gone, { queries: 2 }, month);
  counts.add(f.org, { queries: 1 }, month);
  // Deleted between the lookup and the insert: the first try fails, the next one finds nothing to add to.
  let flushed: Promise<void> | undefined;
  await prisma.$transaction(async (tx) => {
    await tx.organization.delete({ where: { id: gone } });
    flushed = counts.flush();
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  await flushed;
  expect(console.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"failed":1'));
  await counts.flush();
  expect(console.error).toHaveBeenCalledOnce();
  expect(await requestMonths()).toEqual([[month, 1]]);
  expect(await addRequestCounts(gone, month, { ...QUERIES, queries: 1 })).toBe('written');
  await expect(admitQuery(gone, 5)).rejects.toThrow();
  expect(await requestMonths(gone)).toEqual([]);
});

it('shows owners their usage, and nobody else', async () => {
  await f.authorize();
  await f.post(batch('u', 3));
  const get = async (query = '') => f.management(`/api/workspace/usage${query}`);
  const usage = workspaceUsageSchema.parse(await (await get()).json()) as WorkspaceUsage;
  const now = await databaseClock();
  expect(usage).toMatchObject({
    workspaceId: f.org,
    period: { from: monthStart(now).toISOString(), to: nextMonth(monthStart(now)).toISOString() },
    events: { value: 3, basis: 'measured' },
    limits: { events: { limit: null, remaining: null, source: 'none' }, queries: { limit: null, remaining: null, source: 'none' } },
    projects: [{ id: f.project, name: 'QA Immutable', events: { value: 3 }, days: [{ events: 3 }] }],
  });
  expect(usage.storage.basis).toBe('estimated');
  expect(usage.storage.value).toBeGreaterThan(0);

  // Before counting began there is no evidence: unknown, not zero.
  const past = workspaceUsageSchema.parse(await (await get('?month=2020-01')).json());
  expect(past).toMatchObject({ events: { value: null, basis: 'unknown' }, queries: { value: null, basis: 'unknown' }, limits: null });
  expect((await get('?month=2999-01')).status).toBe(422);
  expect((await get('?month=2026-13')).status).toBe(422);

  vi.spyOn(clickhouse, 'query').mockRejectedValueOnce(new Error('QA storage outage'));
  expect(await (await get()).json()).toMatchObject({ events: { value: 3 }, storage: { value: null, basis: 'unknown' } });

  // Usage outlives the project it came from.
  await prisma.workspaceEventDay.create({
    data: { organizationId: f.org, projectId: 'deleted-project', day: monthStart(now), shard: 0, events: 4 },
  });
  expect(((await (await get()).json()) as WorkspaceUsage).projects).toContainEqual(expect.objectContaining({ id: 'deleted-project', name: null }));

  const [owner] = await prisma.member.findMany({ where: { organizationId: f.org } });
  const second = await prisma.user.create({
    data: { id: randomUUID(), name: 'QA', email: `qa-usage-${randomUUID()}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
  });
  try {
    await prisma.member.create({ data: { id: randomUUID(), organizationId: f.org, userId: second.id, role: 'owner', createdAt: now } });
    for (const role of ['admin', 'member']) {
      await prisma.member.update({ where: { id: owner?.id }, data: { role } });
      expect(await refusal(await get()), role).toMatchObject({ status: 403, code: 'forbidden' });
    }
  } finally {
    await prisma.member.update({ where: { id: owner?.id }, data: { role: 'owner' } });
    await prisma.user.delete({ where: { id: second.id } });
  }
});
