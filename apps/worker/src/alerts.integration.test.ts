import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createClickHouseClient, createMaintenanceClickHouseClient, insertEvents, normalizeEvent, purgeProject } from '@logbird/clickhouse';
import { type AlertRuleKind, type EventInput, alertCondition, alertWebhookBodySchema, createAlertRuleSchema } from '@logbird/contracts';
import { closeProjectLocks, type Prisma, prisma } from '@logbird/database';
import { encryptWebhookSecret } from '@logbird/database/webhooks';
import { generateWebhookSecret, verifyWebhook } from '@logbird/sdk';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { evaluateProject } from './alert-evaluation';
import { pruneAlerts, sendAlertEmails } from './alert-messages';
import { env } from './env';
import { deliverWebhooks } from './webhook-delivery';

const ch = createClickHouseClient();
const run = randomUUID().slice(0, 8);
const secretKey = Buffer.alloc(32, 7);
const mailpit = process.env.MAILPIT_URL || 'http://127.0.0.1:8025';
const projects: string[] = [];
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const received: { body: string; headers: IncomingHttpHeaders }[] = [];
const receiver = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += String(chunk);
  received.push({ body, headers: req.headers });
  res.writeHead(204).end();
});
let url = '';

beforeAll(async () => {
  // Alerts here only ever reach this machine.
  expect(['127.0.0.1', 'localhost', '::1']).toContain(process.env.SMTP_HOST);
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/alerts`;
});

const mail = async (address: string) => {
  const response = await fetch(new URL(`/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`, mailpit));
  expect(response.ok).toBe(true);
  return ((await response.json()) as { messages: { ID: string; Subject: string; MessageID: string }[] }).messages;
};

/** A workspace with one admin, one project, and one webhook on the loopback receiver. */
async function fixture(name: string) {
  const id = `qa-alerts-${run}-${name}`;
  const email = `${id}@example.invalid`;
  const secret = generateWebhookSecret();
  projects.push(id);
  await prisma.organization.create({
    data: {
      id,
      name: id,
      slug: id,
      createdAt: ago(5000),
      projects: { create: { id, name: 'Example shop', slug: id, createdAt: ago(5000) } },
      members: { create: { id, role: 'admin', createdAt: ago(5000), user: { create: { id, name: 'Example person', email } } } },
    },
  });
  await prisma.webhookEndpoint.create({
    data: { id, projectId: id, url, secrets: { create: { ciphertext: encryptWebhookSecret(secret, secretKey) } } },
  });
  const rule = (kind: AlertRuleKind, settings: object, state: Partial<Prisma.AlertRuleUncheckedCreateInput> = {}) => {
    const input = createAlertRuleSchema.parse({ name: `Example ${kind}`, kind, ...settings });
    return prisma.alertRule.create({
      data: {
        projectId: id,
        name: input.name,
        kind,
        q: input.q,
        condition: alertCondition(kind, input),
        cooldownMinutes: input.cooldownMinutes,
        emailUserIds: [id],
        webhookEndpointIds: [id],
        createdAt: ago(10),
        updatedAt: ago(10),
        activeFrom: ago(10),
        armedAt: ago(10),
        ...state,
      },
    });
  };
  const store = (events: { id: string; minutes: number; event?: Partial<EventInput> }[]) =>
    insertEvents(
      ch,
      events.map(({ id: eventId, minutes, event }) => {
        const receivedAt = ago(minutes);
        const row = normalizeEvent(
          { id: eventId, action: 'auth.failed', occurredAt: receivedAt.toISOString(), ...event },
          { projectId: id, receivedAt },
        );
        if (!row.ok) throw new Error(row.reason);
        return row.row;
      }),
    );
  const incidents = (ruleId: string) => prisma.alertIncident.findMany({ where: { ruleId }, orderBy: [{ openedAt: 'asc' }, { groupKey: 'asc' }] });
  const messages = async () =>
    (await prisma.alertNotification.findMany({ where: { rule: { projectId: id } }, orderBy: { createdAt: 'asc' } })).map(({ type }) =>
      type.replace('logbird.alert.', ''),
    );
  return { id, email, secret, rule, store, incidents, messages, evaluate: (serverSeen = true) => evaluateProject(ch, id, serverSeen) };
}
const reload = (id: string) => prisma.alertRule.findUniqueOrThrow({ where: { id } });
const deliver = (projectId: string) =>
  deliverWebhooks(
    ch,
    {
      secretKey,
      concurrency: 4,
      perEndpoint: 2,
      failureLimit: 5,
      transport: { allowHttp: true, allowAddress: (address) => address === '127.0.0.1' },
    },
    projectId,
  );

afterAll(async () => {
  const maintenance = createMaintenanceClickHouseClient();
  try {
    for (const id of projects) {
      const IDs = (await mail(`${id}@example.invalid`)).map(({ ID }) => ID);
      if (IDs.length)
        await fetch(new URL('/api/v1/messages', mailpit), {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ IDs }),
        });
      await purgeProject(maintenance, id);
      await prisma.auditOutbox.deleteMany({ where: { stream: `ws:${id}` } });
      await prisma.organization.deleteMany({ where: { id } });
      await prisma.user.deleteMany({ where: { id: { startsWith: id } } });
    }
  } finally {
    receiver.close();
    await Promise.all([ch.close(), maintenance.close(), prisma.$disconnect(), closeProjectLocks()]);
  }
}, 360_000);

it('fires a match once across concurrent and repeated evaluations, delivers it by email and signed webhook, then resolves', async () => {
  const f = await fixture('match');
  const rule = await f.rule('match', { q: 'action:auth.failed' });
  await f.store([
    { id: 'first', minutes: 3 },
    { id: 'second', minutes: 2 },
    { id: 'before-the-rule', minutes: 11 },
  ]);
  await Promise.all([f.evaluate(), f.evaluate()]);
  await f.evaluate();
  const [incident, ...more] = await f.incidents(rule.id);
  expect(more).toEqual([]);
  expect(incident).toMatchObject({ openValue: 2, lastValue: 2, sampleEventIds: ['second', 'first'], suppressedReason: null, resolvedAt: null });
  expect(incident?.notifiedAt).not.toBeNull();
  expect(await f.messages()).toEqual(['firing']);

  // Two senders at the same time still send one email and one request.
  await Promise.all([sendAlertEmails(f.id), sendAlertEmails(f.id), deliver(f.id), deliver(f.id)]);
  const sent = await prisma.alertEmail.findMany({ where: { projectId: f.id } });
  expect(sent).toMatchObject([{ status: 'sent', attempts: 1 }]);
  await expect.poll(async () => (await mail(f.email)).map(({ Subject }) => Subject)).toEqual(['Alert: Example match']);
  expect((await mail(f.email))[0]?.MessageID).toContain(sent[0]?.id);
  // A stalled machine can cost an attempt. Retry it as the worker does: it still arrives exactly once.
  const sendAgain = async () => {
    await prisma.webhookDelivery.updateMany({ where: { endpointId: f.id, status: 'pending', leaseUntil: null }, data: { nextAttemptAt: ago(1) } });
    await deliver(f.id);
    return received.length;
  };
  await expect.poll(sendAgain, { timeout: 30_000 }).toBe(1);
  expect(await prisma.webhookDelivery.findMany({ where: { endpointId: f.id } })).toMatchObject([{ status: 'succeeded' }]);
  const [request] = received.splice(0);
  const headers = request?.headers ?? {};
  await verifyWebhook({ payload: request?.body ?? '', headers: headers as Record<string, string>, secret: f.secret });
  const body = alertWebhookBodySchema.parse(JSON.parse(request?.body ?? ''));
  expect(headers['webhook-id']).toBe(body.id);
  expect(body).toMatchObject({
    type: 'logbird.alert.firing',
    rule: { id: rule.id },
    incidents: [{ id: incident?.id, openValue: 2 }],
    moreIncidents: 0,
  });
  const evidence = new URL(body.incidents[0]?.evidenceUrl ?? '');
  expect(evidence.pathname).toBe(`/p/${f.id}/events`);
  expect(evidence.searchParams.get('q')).toBe('action:auth.failed');
  const [from = '', to = ''] = evidence.searchParams.get('range')?.split('..') ?? [];
  expect(+new Date(to) - +new Date(from)).toBeGreaterThan(50_000);

  // A new match adds to the open incident without another message.
  await f.store([{ id: 'third', minutes: 0.5 }]);
  await prisma.alertRule.update({ where: { id: rule.id }, data: { evaluatedThrough: ago(1) } });
  await f.evaluate();
  expect(await f.incidents(rule.id)).toMatchObject([{ lastValue: 3, peakValue: 3, resolvedAt: null }]);
  await prisma.alertRule.update({ where: { id: rule.id }, data: { evaluatedThrough: ago(0.4), lastMatchAt: ago(16) } });
  await f.evaluate();
  expect(await f.incidents(rule.id)).toMatchObject([{ resolvedReason: 'recovered', openKey: null }]);
  expect(await f.messages()).toEqual(['firing', 'resolved']);
  const audit = await prisma.auditOutbox.findMany({ where: { stream: `ws:${f.id}` } });
  expect(audit.map(({ payload }) => (payload as { action: string }).action).sort()).toEqual(['alert.fired', 'alert.resolved']);
}, 90_000);

it('does not mistake accepted but unstored events, or an outage of Logbird, for silence', async () => {
  const f = await fixture('silence');
  const quiet = await f.rule('silence', { silenceMinutes: 5 }, { lastMatchAt: ago(4), evaluatedThrough: ago(4), lastEvaluatedAt: ago(1) });
  const low = await f.rule('threshold', { windowMinutes: 5, comparator: '<', value: 1 }, { evaluatedThrough: ago(4), lastEvaluatedAt: ago(1) });
  const present = await f.rule('match', { q: 'action:late.event' });
  const receipt = { projectId: f.id, eventId: 'late' };
  await prisma.ingestReceipt.create({ data: { ...receipt, organizationId: f.id, fingerprint: 'qa', receivedAt: ago(3), eventAt: ago(3) } });
  await prisma.alertRule.updateMany({ where: { id: { in: [quiet.id, low.id] } }, data: { lastMatchAt: ago(9) } });
  await f.evaluate();
  // Everything up to the accepted event was read; the rest is unknown.
  expect(+((await reload(quiet.id)).evaluatedThrough ?? 0)).toBeLessThan(+ago(2.9));
  expect([...(await f.incidents(quiet.id)), ...(await f.incidents(low.id))]).toEqual([]);

  // It is stored late, with its original arrival time, and still counts.
  await f.store([{ id: 'late', minutes: 3, event: { action: 'late.event' } }]);
  await prisma.ingestReceipt.updateMany({ where: receipt, data: { confirmedAt: new Date() } });
  await f.evaluate();
  expect(await f.incidents(present.id)).toMatchObject([{ sampleEventIds: ['late'] }]);
  expect(await f.incidents(quiet.id)).toEqual([]);

  // No API server: rules about absence say so and decide nothing. The others go on.
  const silent = { lastMatchAt: ago(60), evaluatedThrough: ago(1), lastEvaluatedAt: ago(30) };
  await prisma.alertRule.update({ where: { id: quiet.id }, data: silent });
  await f.evaluate(false);
  expect(await reload(quiet.id)).toMatchObject({ evaluationError: 'ingest_unavailable', lastEvaluatedAt: silent.lastEvaluatedAt });
  expect((await reload(present.id)).evaluationError).toBeNull();
  // It is back after 30 minutes: silence is measured from here, not from before the outage.
  await f.evaluate();
  const back = await reload(quiet.id);
  expect(back.evaluationError).toBeNull();
  expect(+(back.observedFrom ?? 0)).toBeGreaterThan(+ago(1));
  expect(await f.incidents(quiet.id)).toEqual([]);
  await prisma.alertRule.update({ where: { id: quiet.id }, data: { observedFrom: ago(6), evaluatedThrough: ago(1) } });
  await f.evaluate();
  expect(await f.incidents(quiet.id)).toMatchObject([{ resolvedAt: null, notifiedAt: expect.any(Date) }]);
}, 60_000);

it('sends one message for several groups, and applies cooldown, mute and the hourly email limit', async () => {
  const f = await fixture('groups');
  const actor = (id: string) => ({ actor: { id } });
  const rule = await f.rule('threshold', { q: 'action:auth.failed', windowMinutes: 5, comparator: '>', value: 1, groupBy: 'actor' });
  await f.store(
    ['a', 'b', 'c'].flatMap((id) => [1, 2].map((n) => ({ id: `${id}${n}`, minutes: 1, event: actor(id === 'c' && n === 2 ? 'd' : id) }))),
  );
  await f.evaluate();
  expect((await f.incidents(rule.id)).map(({ groupKey, openValue }) => [groupKey, openValue])).toEqual([
    ['a', 2],
    ['b', 2],
  ]);
  const body = (await prisma.alertNotification.findFirstOrThrow({ where: { ruleId: rule.id } })).body as { incidents: { evidenceUrl: string }[] };
  expect(body.incidents).toHaveLength(2);
  expect(new URL(body.incidents[0]?.evidenceUrl ?? '').searchParams.get('q')).toMatch(/^\(action:auth\.failed\) actor:"?[ab]"?$/);

  // Both recover, then fire again within the cooldown: recorded, not sent, until the cooldown ends.
  const reopen = async () => {
    await prisma.alertIncident.updateMany({ where: { ruleId: rule.id, resolvedAt: null }, data: { resolvedAt: new Date(), openKey: null } });
    await prisma.alertRule.update({ where: { id: rule.id }, data: { evaluatedThrough: ago(1) } });
    await f.evaluate();
    return (await f.incidents(rule.id)).slice(-2);
  };
  expect(await reopen()).toMatchObject([
    { suppressedReason: 'cooldown', notifiedAt: null },
    { suppressedReason: 'cooldown', notifiedAt: null },
  ]);
  await prisma.alertRule.update({ where: { id: rule.id }, data: { cooldownMinutes: 0, evaluatedThrough: ago(1) } });
  await f.evaluate();
  expect((await f.incidents(rule.id)).slice(-2)).toMatchObject([{ suppressedReason: null }, { suppressedReason: null }]);
  expect(await f.messages()).toEqual(['firing', 'firing']);

  await prisma.alertRule.update({ where: { id: rule.id }, data: { mutedUntil: new Date(Date.now() + 3_600_000) } });
  expect(await reopen()).toMatchObject([{ suppressedReason: 'muted' }, { suppressedReason: 'muted' }]);
  await prisma.alertRule.update({ where: { id: rule.id }, data: { mutedUntil: null, evaluatedThrough: ago(1) } });
  await f.evaluate();
  expect(await f.messages()).toEqual(['firing', 'firing']);

  // At the limit, webhooks go on and the recipients are told once.
  const notification = await prisma.alertNotification.findFirstOrThrow({ where: { ruleId: rule.id } });
  const now = new Date();
  await prisma.alertEmail.createMany({
    data: Array.from({ length: env.ALERT_EMAILS_PER_HOUR }, (_, index) => ({
      notificationId: notification.id,
      userId: `qa-${index}`,
      projectId: f.id,
      status: 'sent',
      createdAt: now,
      nextAttemptAt: now,
    })),
  });
  await reopen();
  await reopen();
  expect((await f.messages()).filter((type) => type === 'rate_limited')).toHaveLength(1);
  await prisma.alertRule.update({ where: { id: rule.id }, data: { webhookEndpointIds: [] } });
  expect(await reopen()).toMatchObject([{ suppressedReason: 'rate_limited' }, { suppressedReason: 'rate_limited' }]);
}, 60_000);

it('keeps a rule that cannot run away from the others, and catches up without a duplicate after a failure', async () => {
  const f = await fixture('isolation');
  const broken = await f.rule('match', {}, { q: 'action:' + '('.repeat(3) });
  const regex = await f.rule('match', {}, { q: 'message:/(?=x)/' });
  const healthy = await f.rule('threshold', { windowMinutes: 1, comparator: '>', value: 1 }, { evaluatedThrough: ago(9) });
  await f.store([
    { id: 'burst-1', minutes: 7 },
    { id: 'burst-2', minutes: 7 },
  ]);
  await f.evaluate();
  for (const rule of [broken, regex]) expect(await reload(rule.id)).toMatchObject({ evaluationError: 'query_invalid', evaluatedThrough: null });
  // The burst passed while nothing was evaluated.
  expect(await f.incidents(healthy.id)).toMatchObject([{ peakValue: 2, lastValue: 0, sampleEventIds: expect.arrayContaining(['burst-1']) }]);
  await prisma.alertRule.update({ where: { id: healthy.id }, data: { evaluatedThrough: ago(1) } });
  await f.evaluate();
  await prisma.alertRule.update({ where: { id: healthy.id }, data: { evaluatedThrough: ago(1) } });
  await f.evaluate();
  expect(await f.incidents(healthy.id)).toMatchObject([{ resolvedReason: 'recovered' }]);
}, 60_000);

it('does not tell one tenant about the project, reports a lost channel once, and rechecks membership', async () => {
  const f = await fixture('channels');
  const rule = await f.rule('match', { q: 'action:auth.failed' });
  await f.store([{ id: 'one', minutes: 2 }]);
  await f.evaluate();
  // Both channels change between the alert and its delivery.
  await prisma.webhookEndpoint.update({ where: { id: f.id }, data: { scopeTenantId: 'tenant-a' } });
  await prisma.member.delete({ where: { id: f.id } });
  received.length = 0;
  await Promise.all([deliver(f.id), sendAlertEmails(f.id)]);
  expect(received).toEqual([]);
  expect(await prisma.webhookDelivery.findMany({ where: { endpointId: f.id } })).toMatchObject([{ status: 'skipped' }]);
  expect(await prisma.alertEmail.findMany({ where: { projectId: f.id } })).toMatchObject([{ status: 'skipped' }]);
  expect(await mail(f.email)).toEqual([]);

  // An address SMTP refuses: retried later, and given up after a day.
  await prisma.user.create({ data: { id: `${f.id}-owner`, name: 'Example owner', email: `${f.id}-no-address` } });
  await prisma.member.create({ data: { id: f.id, organizationId: f.id, userId: `${f.id}-owner`, role: 'owner', createdAt: new Date() } });
  for (let turn = 0; turn < 2; turn++) {
    await prisma.alertRule.update({ where: { id: rule.id }, data: { evaluatedThrough: ago(1) } });
    await f.evaluate();
  }
  expect(await reload(rule.id)).toMatchObject({ channelError: 'webhook_scoped' });
  expect((await f.messages()).filter((type) => type === 'channel_error')).toHaveLength(1);
  await sendAlertEmails(f.id);
  const where = { userId: `${f.id}-owner` };
  const failing = await prisma.alertEmail.findFirstOrThrow({ where });
  expect(failing).toMatchObject({ status: 'pending', attempts: 1, sentAt: null });
  expect(+failing.nextAttemptAt).toBeGreaterThan(Date.now() + 1000);
  await prisma.alertEmail.updateMany({ where, data: { createdAt: ago(1441), nextAttemptAt: ago(1) } });
  await sendAlertEmails(f.id);
  expect(await prisma.alertEmail.findFirstOrThrow({ where })).toMatchObject({ status: 'failed' });
}, 60_000);

it('opens on an outbox it knows nothing about, resolves only on a fresh healthy report, and prunes old history', async () => {
  const f = await fixture('capture');
  const rule = await f.rule('capture_health', { captureSource: 'orders', staleMinutes: 5 });
  await f.evaluate();
  expect(await f.incidents(rule.id)).toMatchObject([{ captureProblem: 'missing', evidenceFrom: expect.any(Date) }]);
  const report = {
    schema: 'logbird.capture-health.v1',
    source: 'orders',
    checkedAt: new Date().toISOString(),
    status: 'ok',
    reasons: [],
    pending: {
      count: 0,
      neverAttempted: 0,
      inFlight: 0,
      interrupted: 0,
      awaitingReceipt: 0,
      oldestAt: null,
      oldestAgeSeconds: null,
      lastAttemptAt: null,
      failures: [],
    },
    rejected: { unresolved: 0, oldestAt: null, codes: [] },
    delivered: { lastAt: null },
    thresholds: { warnAfterSeconds: 60, criticalAfterSeconds: 600 },
  };
  const save = (checkedAt: Date | null) =>
    prisma.captureHealthReport.upsert({
      where: { projectId_source: { projectId: f.id, source: 'orders' } },
      create: { projectId: f.id, source: 'orders', receivedAt: new Date(), checkedAt, report },
      update: { checkedAt },
    });
  await save(null);
  await f.evaluate();
  expect(await f.incidents(rule.id)).toMatchObject([{ captureProblem: 'unreadable', resolvedAt: null }]);
  await save(ago(6));
  await f.evaluate();
  expect(await f.incidents(rule.id)).toMatchObject([{ captureProblem: 'stale', resolvedAt: null }]);
  await save(new Date());
  await f.evaluate();
  expect(await f.incidents(rule.id)).toMatchObject([{ resolvedReason: 'recovered' }]);
  expect(await f.messages()).toEqual(['firing', 'resolved']);

  const old = ago(91 * 1440);
  await prisma.alertIncident.updateMany({ where: { ruleId: rule.id }, data: { resolvedAt: old } });
  await prisma.alertNotification.updateMany({ where: { ruleId: rule.id, type: 'logbird.alert.firing' }, data: { createdAt: old } });
  await pruneAlerts(f.id);
  expect(await f.incidents(rule.id)).toEqual([]);
  expect(await f.messages()).toEqual(['resolved']);
}, 60_000);
