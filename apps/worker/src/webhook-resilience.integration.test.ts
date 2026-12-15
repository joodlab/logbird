import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createClient } from '@clickhouse/client';
import { createClickHouseClient, createMaintenanceClickHouseClient, insertEvents, normalizeEvent, purgeProject } from '@logbird/clickhouse';
import { closeProjectLocks, prisma, type WebhookEndpoint } from '@logbird/database';
import { encryptWebhookSecret, WEBHOOK_LOG_RETENTION_MS, webhookSecretKey } from '@logbird/database/webhooks';
import { generateWebhookSecret, verifyWebhook } from '@logbird/sdk';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { deliverWebhooks } from './webhook-delivery';
import { discoverWebhookDeliveries } from './webhook-discovery';
import { pruneWebhookLogs } from './webhook-retention';

const projectId = `qa-webhook-resilience-${randomUUID()}`;
const ch = createClickHouseClient();
const secret = generateWebhookSecret();
const key = webhookSecretKey(process.env.BETTER_AUTH_SECRET ?? '', process.env.WEBHOOK_SECRET_KEY || undefined);
const requests: { path: string; payload: string; headers: IncomingHttpHeaders }[] = [];
const acceptedIds: string[] = [];
const rejectedRequests: unknown[] = [];
// Runs while a request is in flight: after the receiver read it, before it answers.
let inFlight: (() => Promise<unknown>) | undefined;
const receiver = createServer(async (req, res) => {
  req.setEncoding('utf8');
  let payload = '';
  for await (const chunk of req) payload += chunk;
  const path = req.url ?? '';
  requests.push({ path, payload, headers: req.headers });
  if (path === '/clock-skew') {
    try {
      const event = await verifyWebhook<{ id: string }>({ payload, headers: req.headers, secret, now: Math.floor(vi.getRealSystemTime() / 1000) });
      acceptedIds.push(event.id);
    } catch (error) {
      rejectedRequests.push(error);
      res.writeHead(401).end();
      return;
    }
  }
  await inFlight?.();
  if (path === '/gone') res.writeHead(410).end();
  else if (path === '/upgrade') res.writeHead(101, { Connection: 'Upgrade', Upgrade: 'qa-fixture' }).end();
  else res.writeHead(204).end();
});

const options = {
  secretKey: key,
  concurrency: 1,
  perEndpoint: 1,
  failureLimit: 2,
  transport: { allowHttp: true, totalTimeoutMs: 1500, allowAddress: (address: string) => address === '127.0.0.1' },
};

async function endpoint(path: string, enabled = true, filterQuery = '') {
  const { port } = receiver.address() as AddressInfo;
  return prisma.webhookEndpoint.create({
    data: {
      projectId,
      url: `http://127.0.0.1:${port}/${path}`,
      enabled,
      filterQuery,
      cursorReceivedAt: new Date(Date.now() - 60_000),
      secrets: { create: { ciphertext: encryptWebhookSecret(secret, key) } },
    },
  });
}

async function storeEvents(ids: string[], receivedAt = new Date(Date.now() - 45_000), action = 'qa.webhook', occurredAt?: Date) {
  await insertEvents(
    ch,
    ids.map((id) => {
      const normalized = normalizeEvent({ action, id, ...(occurredAt && { occurredAt: occurredAt.toISOString() }) }, { projectId, receivedAt });
      if (!normalized.ok) throw new Error(normalized.reason);
      return normalized.row;
    }),
  );
  return receivedAt;
}

const enqueue = (hook: WebhookEndpoint, eventId: string, receivedAt: Date) =>
  prisma.webhookDelivery.create({ data: { endpointId: hook.id, eventId, receivedAt, expiresAt: new Date(Date.now() + WEBHOOK_LOG_RETENTION_MS) } });
const log = (id: string) => prisma.webhookDelivery.findUniqueOrThrow({ where: { id }, include: { attempts: { orderBy: { number: 'asc' } } } });
const tick = (client = ch) => deliverWebhooks(client, options, projectId);

beforeAll(async () => {
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  await prisma.organization.create({ data: { id: projectId, slug: projectId, name: projectId, createdAt: new Date() } });
  await prisma.project.create({ data: { id: projectId, organizationId: projectId, slug: projectId, name: projectId } });
});

afterEach(async () => {
  requests.length = 0;
  acceptedIds.length = 0;
  rejectedRequests.length = 0;
  inFlight = undefined;
  await prisma.webhookEndpoint.deleteMany({ where: { projectId } });
});

afterAll(async () => {
  receiver.closeAllConnections();
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
  const maintenance = createMaintenanceClickHouseClient();
  try {
    await purgeProject(maintenance, projectId);
  } finally {
    try {
      await prisma.organization.deleteMany({ where: { id: projectId } });
    } finally {
      await Promise.all([ch.close(), maintenance.close(), prisma.$disconnect(), closeProjectLocks()]);
    }
  }
}, 360_000);

it('settles HTTP 101 as a failed attempt and sends the next delivery to a different endpoint', async () => {
  const time = await storeEvents(['qa-upgrade', 'qa-healthy']);
  const upgrade = await enqueue(await endpoint('upgrade'), 'qa-upgrade', time);
  await tick();
  expect(await log(upgrade.id)).toMatchObject({
    status: 'pending',
    leaseUntil: null,
    attempts: [{ status: 'failed', responseCode: 101, error: 'network_error' }],
  });

  const healthy = await enqueue(await endpoint('healthy'), 'qa-healthy', time);
  await tick();
  expect(await log(healthy.id)).toMatchObject({ status: 'succeeded', attempts: [{ status: 'succeeded', responseCode: 204 }] });
  expect(requests.map(({ path }) => path)).toEqual(['/upgrade', '/healthy']);
});

it('sweeps old terminal records and attempts while an old pending event waits for re-enable', async () => {
  const old = new Date(Date.now() - WEBHOOK_LOG_RETENTION_MS - 10_000);
  await storeEvents(['qa-old'], old);
  const hook = await endpoint('reenabled', false);
  const pending = await prisma.webhookDelivery.create({
    data: {
      endpointId: hook.id,
      eventId: 'qa-old',
      receivedAt: old,
      createdAt: old,
      expiresAt: old,
      nextAttemptAt: old,
      attemptNumber: 1,
      attempts: { create: { number: 1, startedAt: old, status: 'failed' } },
    },
  });
  const terminal = await prisma.webhookDelivery.create({ data: { endpointId: hook.id, eventId: 'qa-expired', status: 'failed', expiresAt: old } });
  await pruneWebhookLogs(projectId);
  expect(await prisma.webhookDelivery.findUnique({ where: { id: terminal.id } })).toBeNull();
  expect(await log(pending.id)).toMatchObject({ status: 'pending', attempts: [] });
  await tick();
  expect(requests).toEqual([]);

  await prisma.webhookEndpoint.update({ where: { id: hook.id }, data: { enabled: true } });
  const started = Date.now();
  await tick();
  const sent = await log(pending.id);
  expect(sent).toMatchObject({ status: 'succeeded', attempts: [{ number: 2, status: 'succeeded' }] });
  expect(+sent.expiresAt).toBeGreaterThanOrEqual(started + WEBHOOK_LOG_RETENTION_MS);
  expect(+sent.expiresAt).toBeLessThanOrEqual(Date.now() + WEBHOOK_LOG_RETENTION_MS);
  expect(requests.map(({ headers }) => headers['webhook-id'])).toEqual(['qa-old']);
});

it('preserves signed IDs for queued legacy deliveries with dotted, Unicode, and reserved-prefix IDs', async () => {
  const ids = ['qa.dot', 'qa-مرحبا', 'lb1_cWEuZG90'];
  const time = await storeEvents(ids, undefined, 'qa.webhook.encoded');
  const hook = await endpoint('encoded-ids', true, 'action:qa.webhook.encoded');
  for (const id of ids) await enqueue(hook, id, time);
  for (const _ of ids) await tick();
  expect(requests).toHaveLength(3);
  const headerIds = new Map<string, string>();
  for (const request of requests) {
    const event = await verifyWebhook<{ id: string }>({ ...request, secret });
    const header = request.headers['webhook-id'];
    expect(typeof header).toBe('string');
    if (typeof header === 'string') headerIds.set(event.id, header);
  }
  expect(headerIds).toEqual(
    new Map([
      ['qa.dot', 'lb1_cWEuZG90'],
      ['qa-مرحبا', `lb1_${Buffer.from('qa-مرحبا').toString('base64url')}`],
      ['lb1_cWEuZG90', `lb1_${Buffer.from('lb1_cWEuZG90').toString('base64url')}`],
    ]),
  );
});

it.each([5.3, 10.8])(
  'retries without charging the endpoint when eligibility takes %s seconds in PostgreSQL',
  { timeout: 25_000 },
  async (seconds) => {
    const time = await storeEvents([`qa-slow-eligibility-${seconds}`]);
    const hook = await endpoint('slow-eligibility');
    const delivery = await enqueue(hook, `qa-slow-eligibility-${seconds}`, time);
    let checks = 0;
    let slept = false;
    let eligibility: Promise<unknown> | undefined;
    try {
      const { totalTimeoutMs: _, ...transport } = options.transport;
      await deliverWebhooks(
        ch,
        {
          ...options,
          transport,
          // The final eligibility check runs in PostgreSQL inside the dispatch transaction, under the endpoint and
          // delivery locks: make that transaction slow, past the connect (5 s) or total (10 s) budget.
          beforeRequest: async (tx) => {
            checks++;
            eligibility = tx.$executeRaw`SELECT pg_sleep(${seconds}::double precision)`;
            await eligibility;
            // A completed statement alone cannot tell whether Prisma closed the transaction while it was running.
            await tx.$queryRaw`SELECT 1`;
            slept = true;
          },
        },
        projectId,
      );
      expect(checks).toBe(1);
      expect(slept).toBe(seconds < 10);
      if (seconds > 10) await expect(eligibility).rejects.toThrow(/statement timeout|57014/);
      // The shorter sleep spends the connect budget. PostgreSQL cancels the longer one before the total deadline.
      const [paused] = (await log(delivery.id)).attempts;
      expect(paused?.latencyMs).toBeGreaterThanOrEqual(seconds < 10 ? seconds * 1000 : 8000);
      expect(paused?.latencyMs).toBeLessThan(10_000);
      expect(await log(delivery.id)).toMatchObject({
        status: 'pending',
        leaseUntil: null,
        attempts: [{ error: 'lookup_failed', responseCode: null }],
      });
      const past = new Date(Date.now() - 1000);
      await prisma.webhookDelivery.update({ where: { id: delivery.id }, data: { nextAttemptAt: past, retryUntil: past } });
      await tick();
      expect(await log(delivery.id)).toMatchObject({ status: 'failed', attempts: [{ error: 'lookup_failed' }] });
      expect(await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: hook.id } })).toMatchObject({
        enabled: true,
        consecutiveFailures: 0,
        failingSince: null,
      });
      expect(await prisma.webhookDisableNotice.count({ where: { endpointId: hook.id } })).toBe(0);
      expect(requests).toEqual([]);
    } finally {
      await eligibility?.catch(() => undefined);
      expect(requests).toEqual([]);
    }
  },
);

it('settles a sibling 204 once while PostgreSQL cancels a stalled dispatch', { timeout: 30_000 }, async () => {
  const a = 'qa-stalled-sibling';
  const b = 'qa-acknowledged-sibling';
  const time = await storeEvents([a, b]);
  const hook = await endpoint('sibling');
  const stalled = await enqueue(hook, a, time);
  const acknowledged = await enqueue(hook, b, time);
  let locked!: () => void;
  const holdingLocks = new Promise<void>((resolve) => {
    locked = resolve;
  });
  let pause: Promise<unknown> | undefined;
  await deliverWebhooks(
    ch,
    {
      ...options,
      concurrency: 2,
      perEndpoint: 2,
      transport: { ...options.transport, totalTimeoutMs: 10_000 },
      beforeRequest: async (tx, delivery) => {
        if (delivery.id === stalled.id) {
          pause = tx.$executeRaw`SELECT pg_sleep(15)`;
          locked();
          await pause;
        } else {
          await holdingLocks;
        }
      },
    },
    projectId,
  );
  expect(pause).toBeDefined();
  await expect(pause).rejects.toThrow(/statement timeout|57014/);
  const delivered = await log(acknowledged.id);

  // Simulate the lease elapsing on any stranded claim. A pending B would be eligible for a second POST on this pass.
  const past = new Date(Date.now() - 1000);
  await prisma.webhookDelivery.updateMany({
    where: { id: acknowledged.id, status: 'pending', leaseUntil: { not: null } },
    data: { leaseUntil: past },
  });
  await tick();

  expect(delivered).toMatchObject({ status: 'succeeded', leaseUntil: null, attempts: [{ number: 1, status: 'succeeded', responseCode: 204 }] });
  expect(await log(acknowledged.id)).toEqual(delivered);
  expect(await log(stalled.id)).toMatchObject({ status: 'pending', leaseUntil: null, attempts: [{ number: 1, error: 'lookup_failed' }] });
  expect(requests.map(({ headers }) => headers['webhook-id'])).toEqual([b]);
});

it('keeps scan time monotonic and delivers relative-time matches once on a worker clock behind PostgreSQL', async () => {
  const [{ now }] = await prisma.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS now`;
  const from = new Date(+now - 8 * 60_000);
  const action = 'qa.webhook.clock-skew';
  const hook = await endpoint('clock-skew', true, `action:${action} AND occurredAt:[now-5m TO now]`);
  const where = { id: hook.id };
  const refetch = () => prisma.webhookEndpoint.findUniqueOrThrow({ where });
  const queuedIds = async () =>
    (await prisma.webhookDelivery.findMany({ where: { endpointId: hook.id }, orderBy: { eventId: 'asc' } })).map((d) => d.eventId);
  await prisma.webhookEndpoint.update({ where, data: { createdAt: from, cursorReceivedAt: from } });
  // In a webhook filter, now is each event's arrival time: this event occurred ten minutes before it arrived.
  await storeEvents(['qa-outside-window'], from, action, new Date(+from - 10 * 60_000));
  await storeEvents(['qa-before-failure'], new Date(+from + 4 * 60_000), action);
  await storeEvents(['qa-after-failure'], new Date(+from + 6 * 60_000), action);
  const clock = { now, rollout: new Date(+from - 1) };
  const limited = createClient({
    url: process.env.CLICKHOUSE_URL,
    database: process.env.CLICKHOUSE_DATABASE,
    username: process.env.CLICKHOUSE_USER,
    password: process.env.CLICKHOUSE_PASSWORD,
    clickhouse_settings: { max_bytes_to_read: '1' },
  });
  try {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(from);
    await discoverWebhookDeliveries(ch, await refetch(), clock);
    const committed = await refetch();
    expect(committed).toMatchObject({ cursorReceivedAt: new Date(+from + 5 * 60_000), lastScannedAt: expect.any(Date) });
    expect(await queuedIds()).toEqual(['qa-before-failure']);
    await expect(discoverWebhookDeliveries(limited, committed, clock)).rejects.toThrow('Query exceeded its resource budget');
    const failed = await refetch();
    expect(failed.cursorReceivedAt).toEqual(committed.cursorReceivedAt);
    expect(failed.lastScannedAt).toEqual(committed.lastScannedAt);
    await discoverWebhookDeliveries(ch, failed, clock);
    expect(await refetch()).toMatchObject({ cursorReviewRequired: false });
    expect(await queuedIds()).toEqual(['qa-after-failure', 'qa-before-failure']);
    vi.setSystemTime(vi.getRealSystemTime() - 8 * 60_000);
    await tick();
    await tick();
    await tick();
    expect(rejectedRequests).toEqual([]);
    expect(acceptedIds.sort()).toEqual(['qa-after-failure', 'qa-before-failure']);
  } finally {
    vi.useRealTimers();
    await limited.close();
  }
});

it('retries real stored-event lookup errors and expires the claim without starting another attempt', async () => {
  const time = await storeEvents(['qa-lookup']);
  const hook = await endpoint('lookup');
  const delivery = await enqueue(hook, 'qa-lookup', time);
  const limited = createClient({
    url: process.env.CLICKHOUSE_URL,
    database: process.env.CLICKHOUSE_DATABASE,
    username: process.env.CLICKHOUSE_USER,
    password: process.env.CLICKHOUSE_PASSWORD,
    clickhouse_settings: { max_bytes_to_read: '1' },
  });
  try {
    await tick(limited);
    const first = await log(delivery.id);
    expect(first).toMatchObject({ status: 'pending', leaseUntil: null, attempts: [{ status: 'failed', error: 'lookup_failed' }] });
    expect(first.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
    await prisma.webhookDelivery.update({ where: { id: delivery.id }, data: { nextAttemptAt: new Date() } });
    await tick(limited);
    const second = await log(delivery.id);
    expect(second.attempts.map(({ error }) => error)).toEqual(['lookup_failed', 'lookup_failed']);
    expect(second.retryUntil).toEqual(first.retryUntil);

    const past = new Date(Date.now() - 10_000);
    await prisma.webhookDelivery.update({ where: { id: delivery.id }, data: { nextAttemptAt: past, retryUntil: past } });
    await tick();
    expect(await log(delivery.id)).toMatchObject({
      status: 'failed',
      nextAttemptAt: null,
      leaseUntil: null,
      attemptNumber: 2,
      attempts: second.attempts,
    });
    expect(await prisma.webhookEndpoint.findUnique({ where: { id: hook.id } })).toMatchObject({ enabled: true, consecutiveFailures: 0 });
    expect(requests).toEqual([]);
  } finally {
    await limited.close();
  }
});

it('removes the tentative attempt when a filter edit makes a scope mismatch stale before settlement', async () => {
  const time = await storeEvents(['qa-stale-mismatch']);
  const hook = await endpoint('stale-mismatch', true, 'action:qa.other');
  const delivery = await enqueue(hook, 'qa-stale-mismatch', time);
  // Save a matching filter during the stored-event read: after the worker took its endpoint snapshot, before settlement.
  let edited = false;
  const editing = new Proxy(ch, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== 'query') return typeof value === 'function' ? value.bind(target) : value;
      return async (params: Parameters<typeof ch.query>[0]) => {
        if (!edited) {
          edited = true;
          await prisma.webhookEndpoint.update({ where: { id: hook.id }, data: { filterQuery: 'action:qa.webhook' } });
        }
        return target.query(params);
      };
    },
  });
  await tick(editing);
  expect(edited).toBe(true);
  expect(await log(delivery.id)).toMatchObject({
    status: 'pending',
    leaseUntil: null,
    attemptNumber: 0,
    windowAttempts: 0,
    retryUntil: null,
    attempts: [],
  });
  expect(requests).toEqual([]);

  await tick();
  expect(await log(delivery.id)).toMatchObject({ status: 'succeeded', attemptNumber: 1, attempts: [{ number: 1, status: 'succeeded' }] });
  expect(requests.map(({ path }) => path)).toEqual(['/stale-mismatch']);
});

it('still skips a delivery whose scope mismatch was read under the current settings', async () => {
  const time = await storeEvents(['qa-mismatch']);
  const delivery = await enqueue(await endpoint('mismatch', true, 'action:qa.other'), 'qa-mismatch', time);
  await tick();
  expect(await log(delivery.id)).toMatchObject({ status: 'skipped', attemptNumber: 1, attempts: [{ number: 1, status: 'skipped' }] });
  expect(requests).toEqual([]);
});

// An unbroken failure streak from before the request, as an earlier receiver failure leaves it.
const failing = (id: string) =>
  prisma.webhookEndpoint.update({ where: { id }, data: { consecutiveFailures: 1, failingSince: new Date(Date.now() - 60_000) } });
const disableAudits = () => prisma.auditOutbox.findMany({ where: { stream: `ws:${projectId}` } });

it.each([false, true])('disables on 410 across a description edit (was failing: %s)', async (wasFailing) => {
  const time = await storeEvents(['qa-gone-described']);
  const created = await endpoint('gone');
  const hook = wasFailing ? await failing(created.id) : created;
  const delivery = await enqueue(hook, 'qa-gone-described', time);
  inFlight = () => prisma.webhookEndpoint.update({ where: { id: hook.id }, data: { description: 'edited in flight' } });
  try {
    await tick();
    expect(await log(delivery.id)).toMatchObject({ status: 'failed', attempts: [{ status: 'failed', responseCode: 410 }] });
    expect(await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: hook.id } })).toMatchObject({
      enabled: false,
      disabledReason: 'gone_410',
      description: 'edited in flight',
      consecutiveFailures: wasFailing ? 2 : 1,
      failingSince: hook.failingSince ?? expect.any(Date),
    });
    expect(await disableAudits()).toMatchObject([{ payload: { action: 'webhook.disabled', metadata: { webhook: { reason: 'gone_410' } } } }]);
  } finally {
    await prisma.auditOutbox.deleteMany({ where: { stream: `ws:${projectId}` } });
  }
});

it.each([
  {
    change: 'a disable and re-enable',
    eventId: 'qa-gone-reenabled',
    wasFailing: true,
    apply: async (id: string) => {
      await prisma.webhookEndpoint.update({ where: { id }, data: { enabled: false, disabledReason: 'manual', disabledAt: new Date() } });
      await prisma.webhookEndpoint.update({
        where: { id },
        data: { enabled: true, disabledReason: null, disabledAt: null, consecutiveFailures: 0, failingSince: null },
      });
    },
  },
  {
    change: 'a URL change',
    eventId: 'qa-gone-moved',
    wasFailing: true,
    apply: (id: string) =>
      prisma.webhookEndpoint.update({
        where: { id },
        data: { url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/moved`, consecutiveFailures: 0, failingSince: null },
      }),
  },
  {
    change: 'a URL change and change back',
    eventId: 'qa-gone-restored',
    wasFailing: false,
    apply: async (id: string) => {
      const { url, updatedAt } = await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } });
      await prisma.webhookEndpoint.update({ where: { id }, data: { url: url + '-temporary', updatedAt } });
      await prisma.webhookEndpoint.update({ where: { id }, data: { url, updatedAt } });
    },
  },
])('keeps the endpoint enabled when a 410 arrives after $change', async ({ eventId, wasFailing, apply }) => {
  const time = await storeEvents([eventId]);
  const created = await endpoint('gone');
  const hook = wasFailing ? await failing(created.id) : created;
  const delivery = await enqueue(hook, eventId, time);
  inFlight = () => apply(hook.id);
  await tick();
  expect(await log(delivery.id)).toMatchObject({ status: 'failed', attempts: [{ status: 'failed', responseCode: 410 }] });
  expect(await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: hook.id } })).toMatchObject({
    enabled: true,
    disabledReason: null,
    consecutiveFailures: 0,
    failingSince: null,
  });
  expect(await disableAudits()).toEqual([]);
});
