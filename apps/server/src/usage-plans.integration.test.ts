import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import { apiErrorSchema, type WorkspaceUsage, workspaceUsageSchema } from '@logbird/contracts';
import { databaseClock, monthStart, prisma } from '@logbird/database';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { app } from './app';
import { type ImmutableFixture, immutableFixture } from './immutable-fixture';
import { generateApiKey } from './keys';
import { warnAboutUnconfiguredPlans } from './usage-metering';

// Fictional plans, configured the way an operator would. usage.integration.test.ts covers the default: off.
vi.hoisted(() => {
  process.env.WORKSPACE_PLANS_ENABLED = 'true';
  process.env.WORKSPACE_PLANS = JSON.stringify([
    { id: 'qa-small', monthlyEvents: 3, monthlyQueries: 2 },
    { id: 'qa-open', monthlyEvents: null, monthlyQueries: null },
  ]);
});
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let f: ImmutableFixture;
beforeEach(async () => {
  f = await immutableFixture('qa-plans');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.cleanup();
});

const events = (prefix: string, size: number) =>
  Array.from({ length: size }, (_, index) => ({ id: `${prefix}-${index}`, action: 'booking.updated' }));
const assign = (planId: string) => {
  const data = { planId, updatedAt: new Date() };
  return prisma.workspacePlan.upsert({ where: { organizationId: f.org }, create: { organizationId: f.org, ...data }, update: data });
};
const usage = async (query = '') => {
  const response = await f.management(`/api/workspace/usage${query}`);
  expect(response.status).toBe(200);
  return workspaceUsageSchema.parse(await response.json()) as WorkspaceUsage;
};
const refusal = async (response: Response) => ({ status: response.status, error: apiErrorSchema.parse(await response.json()).error });

it('exposes nothing for a workspace without a plan, or with one that is not configured', async () => {
  await f.authorize();
  const before = await usage();
  expect(before).not.toHaveProperty('plan');
  expect(before.limits?.events).toEqual({ limit: null, remaining: null, source: 'none' });
  await assign('qa-retired');
  expect(await usage()).toEqual(before);
  // No plan is named or listed anywhere in the answer.
  expect(JSON.stringify(before)).not.toMatch(/qa-(?:small|open|retired)/);
  expect((await f.post(events('a', 5))).status).toBe(202);
});

it('says at the start of a server how many workspaces have a plan that is not configured', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const count = async () => {
    warn.mockClear();
    await warnAboutUnconfiguredPlans();
    return warn.mock.calls.length ? (JSON.parse(String(warn.mock.calls[0]?.[0])) as { event: string; workspaces: number }) : undefined;
  };
  // Another fixture of this database may have such a workspace too.
  const before = (await count())?.workspaces ?? 0;
  await assign('qa-small');
  expect((await count())?.workspaces ?? 0).toBe(before);
  await assign('qa-retired');
  expect(await count()).toEqual({ level: 'warn', event: 'usage.plan_not_configured', workspaces: before + 1 });
  // Its own limits hold whatever its plan is.
  await prisma.workspaceLimit.create({ data: { organizationId: f.org, monthlyEvents: 4, monthlyQueries: null, updatedAt: new Date() } });
  expect((await count())?.workspaces ?? 0).toBe(before);
});

it('holds a workspace to its plan, shows it to owners only, and contacts nothing outside', async () => {
  const connect = vi.spyOn(Socket.prototype, 'connect');
  const request = vi.spyOn(globalThis, 'fetch');
  await f.authorize();
  const key = generateApiKey('read');
  await prisma.apiKey.create({ data: { projectId: f.project, name: 'QA read', kind: 'read', hash: key.hash, prefix: key.prefix } });
  const read = () => app.request('/v1/events', { headers: { Authorization: `Bearer ${key.secret}` } });
  await assign('qa-small');

  expect((await f.post(events('a', 2))).status).toBe(202);
  const events429 = await refusal(await f.post(events('b', 2)));
  expect(events429).toMatchObject({ status: 429, error: { code: 'quota_exceeded', details: { metric: 'events', limit: 3, used: 2 } } });
  expect((await f.post(events('b', 1))).status).toBe(202);
  expect([(await read()).status, (await read()).status]).toEqual([200, 200]);
  const queries429 = await refusal(await read());
  expect(queries429).toMatchObject({ status: 429, error: { code: 'quota_exceeded', details: { metric: 'queries', limit: 2 } } });
  // Whoever holds a key learns the limit it hit, not the plan.
  expect(JSON.stringify([events429, queries429])).not.toContain('qa-small');

  const answer = await usage();
  expect(answer.plan).toEqual({ id: 'qa-small', monthlyEvents: 3, monthlyQueries: 2 });
  expect(answer.limits).toMatchObject({
    events: { limit: 3, remaining: 0, source: 'plan' },
    queries: { limit: 2, remaining: 0, source: 'plan' },
  });
  expect(JSON.stringify(answer)).not.toContain('qa-open');
  const last = new Date(monthStart(await databaseClock()).getTime() - 1).toISOString().slice(0, 7);
  expect(await usage(`?month=${last}`)).not.toHaveProperty('plan');

  const [member] = await prisma.member.findMany({ where: { organizationId: f.org } });
  const now = new Date();
  const second = await prisma.user.create({
    data: { id: randomUUID(), name: 'QA', email: `qa-plans-${randomUUID()}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
  });
  try {
    // A workspace always has an owner.
    await prisma.member.create({ data: { id: randomUUID(), organizationId: f.org, userId: second.id, role: 'owner', createdAt: now } });
    for (const role of ['admin', 'member']) {
      await prisma.member.update({ where: { id: member?.id }, data: { role } });
      const refused = await refusal(await f.management('/api/workspace/usage'));
      expect(refused, role).toMatchObject({ status: 403, error: { code: 'forbidden' } });
      expect(JSON.stringify(refused)).not.toContain('qa-');
    }
  } finally {
    await prisma.member.update({ where: { id: member?.id }, data: { role: 'owner' } });
    await prisma.user.delete({ where: { id: second.id } });
  }

  // Everything above used local services only: no payment provider, no other host.
  const local = /^(?:localhost|127\.0\.0\.1|::1)$/;
  // Redis and HTTP pass an options object; the Postgres driver calls `connect(port, host)`.
  const hosts = (connect.mock.calls as unknown[][]).map(([target, second]) => {
    const [options] = [target].flat(2) as (number | { host?: string } | undefined)[];
    const host = typeof options === 'number' ? second : options?.host;
    return typeof host === 'string' ? host : `unknown target ${JSON.stringify(options)}`;
  });
  for (const [input] of request.mock.calls) hosts.push(new URL(input instanceof Request ? input.url : String(input)).hostname);
  expect(hosts.length).toBeGreaterThan(0);
  expect(hosts.filter((host) => !local.test(host))).toEqual([]);
});

it("puts a workspace's own limits before its plan, and applies a change at once", async () => {
  await f.authorize();
  await assign('qa-small');
  await f.post(events('a', 3));
  expect((await f.post(events('b', 1))).status).toBe(429);
  const own = { monthlyEvents: 4, monthlyQueries: null, updatedAt: new Date() };
  await prisma.workspaceLimit.create({ data: { organizationId: f.org, ...own } });
  expect((await f.post(events('b', 1))).status).toBe(202);
  expect((await f.post(events('c', 1))).status).toBe(429);
  expect(await usage()).toMatchObject({
    plan: { id: 'qa-small', monthlyEvents: 3 },
    limits: { events: { limit: 4, source: 'workspace' }, queries: { limit: null, source: 'workspace' } },
  });
  await prisma.workspaceLimit.delete({ where: { organizationId: f.org } });
  expect((await f.post(events('c', 1))).status).toBe(429);
  await assign('qa-open');
  expect((await f.post(events('c', 1))).status).toBe(202);
  expect((await usage()).limits?.events).toEqual({ limit: null, remaining: null, source: 'plan' });
});
