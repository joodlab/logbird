import { randomUUID } from 'node:crypto';
import { purgeProject } from '@logbird/clickhouse';
import type { AlertIncident, AlertOverview, AlertRule } from '@logbird/contracts';
import { prisma } from '@logbird/database';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { app } from './app';
import { captureReport } from './capture-health-fixture';
import { clickhouse } from './clickhouse';
import { ingest } from './ingest';
import { generateApiKey } from './keys';
import { drainTestAudit } from './test-audit';

vi.hoisted(() => {
  process.env.AUTH_RATE_LIMIT_PER_MINUTE = '10000';
  process.env.ALERT_RULES_PER_PROJECT = '6';
});

const id = `qa-alert-api-${randomUUID().slice(0, 8)}`;
const other = `${id}-other`;
const mailpit = process.env.MAILPIT_URL ?? 'http://127.0.0.1:8025';
const users: string[] = [];
const base = `/api/projects/${id}/alerts`;
let admin: { id: string; cookie: string };
let member: { id: string; cookie: string };

const request = (path: string, method = 'GET', cookie = '', body?: unknown, key?: string) =>
  app.request(path, {
    method,
    headers: {
      cookie,
      Origin: process.env.APP_URL ?? 'http://localhost:4600',
      'Content-Type': 'application/json',
      ...(key && { Authorization: `Bearer ${key}` }),
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
async function call<T>(status: number, ...input: Parameters<typeof request>): Promise<T> {
  const response = await request(...input);
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return (text ? JSON.parse(text) : undefined) as T;
}
const refused = async (status: number, ...input: Parameters<typeof request>) =>
  (await call<{ error: { code: string } }>(status, ...input)).error.code;

async function login(name: string, role: string) {
  const email = `${id}-${name}@example.invalid`;
  await call(200, '/api/auth/email-otp/send-verification-otp', 'POST', '', { email, type: 'sign-in' });
  const found = (await (await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`)).json()) as { messages: { ID: string }[] };
  const { Text } = (await (await fetch(`${mailpit}/api/v1/message/${found.messages[0]?.ID}`)).json()) as { Text: string };
  const response = await request('/api/auth/sign-in/email-otp', 'POST', '', { email, otp: Text.match(/\b\d{6}\b/)?.[0] });
  expect(response.status).toBe(200);
  const { user } = (await response.json()) as { user: { id: string } };
  users.push(user.id);
  await prisma.member.create({ data: { id: randomUUID(), userId: user.id, organizationId: id, role, createdAt: new Date() } });
  await prisma.session.updateMany({ where: { userId: user.id }, data: { activeOrganizationId: id } });
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  return { id: user.id, cookie };
}

beforeAll(async () => {
  for (const key of [id, other])
    await prisma.organization.create({
      data: { id: key, name: key, slug: key, createdAt: new Date(), projects: { create: { id: key, name: 'Example shop', slug: key } } },
    });
  await prisma.webhookEndpoint.createMany({
    data: [
      { id, projectId: id, url: 'https://fixture.example.invalid/secret-path', description: 'On-call' },
      { id: `${id}-scoped`, projectId: id, url: 'https://fixture.example.invalid', scopeTenantId: 'tenant-a' },
      { id: other, projectId: other, url: 'https://fixture.example.invalid' },
    ],
  });
  admin = await login('admin', 'owner');
  member = await login('member', 'member');
}, 60_000);

afterAll(async () => {
  for (const key of [id, other]) {
    await drainTestAudit(key);
    await purgeProject(clickhouse, key);
    await prisma.auditOutbox.deleteMany({ where: { stream: `ws:${key}` } });
    await purgeProject(clickhouse, `ws:${key}`);
    await prisma.organization.deleteMany({ where: { id: key } });
  }
  await prisma.user.deleteMany({ where: { id: { in: users } } });
}, 180_000);

const create = (more: object = {}) =>
  call<AlertRule>(201, base, 'POST', admin.cookie, { name: 'Failed sign-ins', kind: 'match', q: 'action:auth.failed', ...more });
const incident = (ruleId: string, more: object = {}) =>
  prisma.alertIncident.create({
    data: {
      ruleId,
      openKey: randomUUID(),
      openedAt: new Date(),
      openValue: 1,
      lastValue: 1,
      peakValue: 1,
      evidenceFrom: new Date(),
      evidenceTo: new Date(),
      ...more,
    },
  });
const actions = async () =>
  (await prisma.auditOutbox.findMany({ where: { stream: `ws:${id}` }, orderBy: { createdAt: 'asc' } })).map(
    ({ payload }) => (payload as { action: string }).action,
  );

it('lets admins manage rules, checks channels and settings, and lets members only read', async () => {
  const rule = await create({ channels: { emails: [member.id, member.id], webhookEndpointIds: [id] } });
  expect(rule).toMatchObject({
    state: 'ok',
    quietMinutes: 15,
    windowMinutes: null,
    channels: { emails: [member.id], webhookEndpointIds: [id] },
    createdBy: { id: admin.id },
    evaluatedThrough: null,
  });
  expect(await call(200, `${base}/${rule.id}`, 'GET', member.cookie)).toMatchObject({ id: rule.id });
  expect(await refused(403, base, 'POST', member.cookie, { name: 'x', kind: 'match' })).toBe('forbidden');
  expect(await refused(403, `${base}/${rule.id}`, 'PATCH', member.cookie, { muted: true })).toBe('forbidden');
  expect(await refused(404, `/api/projects/${other}/alerts`, 'GET', admin.cookie)).toBe('not_found');

  const invalid = (more: object) => refused(400, base, 'POST', admin.cookie, { name: 'x', kind: 'match', ...more });
  expect(await invalid({ channels: { webhookEndpointIds: [`${id}-scoped`] } })).toBe('alert_channel_scoped');
  expect(await invalid({ channels: { webhookEndpointIds: [other] } })).toBe('alert_channel_invalid');
  expect(await invalid({ channels: { emails: ['stranger'] } })).toBe('alert_recipient_invalid');
  expect(await refused(422, base, 'POST', admin.cookie, { name: 'x', kind: 'silence' })).toBe('validation_error');
  expect(await refused(422, base, 'POST', admin.cookie, { name: 'x', kind: 'match', q: '(' })).toBe('invalid_query');
  expect(await refused(422, `${base}/${rule.id}`, 'PATCH', admin.cookie, { windowMinutes: 5 })).toBe('validation_error');

  await create({ kind: 'silence', q: '', silenceMinutes: 60, name: 'Nothing arrives' });
  await call(204, `${base}/${(await create()).id}`, 'DELETE', admin.cookie);
  for (let index = 0; index < 4; index++) await create({ enabled: false });
  expect(await refused(400, base, 'POST', admin.cookie, { name: 'x', kind: 'match' })).toBe('alert_limit_reached');
  await prisma.alertRule.deleteMany({ where: { projectId: id, enabled: false } });
}, 60_000);

it('starts over when the condition changes, and closes what it had open with a message to those who were told', async () => {
  const rule = await create({ name: 'Edited', channels: { emails: [], webhookEndpointIds: [id] } });
  const long = new Date(Date.now() - 600_000);
  await prisma.alertRule.update({ where: { id: rule.id }, data: { activeFrom: long, evaluatedThrough: long } });
  expect((await call<AlertRule>(200, `${base}/${rule.id}`, 'GET', admin.cookie)).state).toBe('evaluation_delayed');
  const open = await incident(rule.id, { notifiedAt: new Date() });
  await call(200, `${base}/${rule.id}`, 'PATCH', admin.cookie, { name: 'Renamed' });
  expect(await prisma.alertIncident.findUnique({ where: { id: open.id } })).toMatchObject({ resolvedAt: null });
  expect(await call(200, `${base}/${rule.id}`, 'PATCH', admin.cookie, { q: 'action:auth.locked' })).toMatchObject({ state: 'ok', name: 'Renamed' });
  expect(await prisma.alertIncident.findUnique({ where: { id: open.id } })).toMatchObject({ resolvedReason: 'rule_changed', openKey: null });
  const messages = await prisma.alertNotification.findMany({ where: { ruleId: rule.id }, include: { deliveries: true } });
  expect(messages).toMatchObject([{ type: 'logbird.alert.resolved', deliveries: [{ endpointId: id, status: 'pending' }] }]);
  const row = await prisma.alertRule.findUniqueOrThrow({ where: { id: rule.id } });
  expect(row.version).toBe(2);
  expect(+row.activeFrom).toBeGreaterThan(+long);

  // Muted: recorded, not sent.
  await incident(rule.id, { notifiedAt: new Date() });
  expect(await call(200, `${base}/${rule.id}`, 'PATCH', admin.cookie, { mutedUntil: new Date(Date.now() + 60_000).toISOString() })).toMatchObject({
    state: 'firing',
  });
  expect(await call(200, `${base}/${rule.id}`, 'PATCH', admin.cookie, { enabled: false })).toMatchObject({ state: 'disabled', firingGroups: 0 });
  expect(await prisma.alertNotification.count({ where: { ruleId: rule.id } })).toBe(1);
  expect(await actions()).toEqual(
    expect.arrayContaining(['alert_rule.created', 'alert_rule.updated', 'alert_rule.muted', 'alert.resolved', 'alert_rule.deleted']),
  );
}, 60_000);

it('acknowledges once, for any member, within the rule', async () => {
  const rule = await create({ name: 'Acknowledged' });
  const [first, second] = [await incident(rule.id, { groupKey: null }), await incident(rule.id)];
  const foreign = await incident((await create({ name: 'Another' })).id);
  const path = `${base}/${rule.id}/acknowledge`;
  expect(await refused(404, path, 'POST', member.cookie, { incidentIds: [first.id, foreign.id] })).toBe('not_found');
  expect((await prisma.alertIncident.findUnique({ where: { id: first.id } }))?.acknowledgedAt).toBeNull();
  await call(200, path, 'POST', member.cookie, { incidentIds: [first.id], note: 'Looking' });
  // Two people at once: nobody replaces the earlier acknowledgement.
  await Promise.all([call(200, path, 'POST', admin.cookie, {}), call(200, path, 'POST', admin.cookie, { note: 'Late' })]);
  const { data } = await call<{ data: AlertIncident[] }>(200, `${base}/${rule.id}/incidents?status=open`, 'GET', member.cookie);
  expect(data.find((row) => row.id === first.id)).toMatchObject({ acknowledgedBy: { id: member.id }, acknowledgeNote: 'Looking' });
  expect(data.find((row) => row.id === second.id)).toMatchObject({ acknowledgedBy: { id: admin.id } });
  expect((await actions()).filter((action) => action === 'alert.acknowledged')).toHaveLength(2);
}, 60_000);

it('sends a test only where it can arrive', async () => {
  const none = await create({ name: 'No channels' });
  expect(await refused(409, `${base}/${none.id}/test`, 'POST', admin.cookie)).toBe('alert_no_channel');
  await prisma.alertRule.update({ where: { id: none.id }, data: { webhookEndpointIds: [id, 'deleted'], emailUserIds: [admin.id] } });
  expect(await call(202, `${base}/${none.id}/test`, 'POST', admin.cookie)).toMatchObject({ emails: 1, webhooks: 1, channelError: 'webhook_missing' });
  const { data } = await call<{ data: { kind: string }[] }>(200, `/api/projects/${id}/webhooks/${id}/deliveries`, 'GET', admin.cookie);
  expect(new Set(data.map(({ kind }) => kind))).toEqual(new Set(['alert']));
}, 60_000);

it('keeps the latest capture report per source, and reports everything else as unknown', async () => {
  await prisma.alertRule.deleteMany({ where: { projectId: id } });
  await create({ kind: 'capture_health', q: '', captureSource: 'never-reported', name: 'Outbox' });
  const key = generateApiKey('ingest');
  await prisma.apiKey.create({ data: { projectId: id, name: 'QA', kind: 'ingest', hash: key.hash, prefix: key.prefix } });
  const report = (status: number, body: unknown) => call<{ accepted?: boolean }>(status, '/v1/capture-health', 'POST', '', body, key.secret);
  const before = new Date(Date.now() - 60_000).toISOString();
  expect(await report(202, captureReport('orders', { status: 'critical' }))).toMatchObject({ accepted: true });
  expect(await report(202, captureReport('orders', { checkedAt: before }))).toMatchObject({ accepted: false });
  await report(202, { ...captureReport('billing'), futureField: 1 });
  await report(202, captureReport('old', { checkedAt: new Date(Date.now() - 3_600_000).toISOString() }));
  await report(422, { source: 'billing', schema: 'logbird.capture-health.v2' });
  await report(422, { status: 'ok' });
  await report(400, '{');
  await report(413, captureReport('large', { rejected: { unresolved: 0, oldestAt: null, codes: [{ code: 'x'.repeat(65_536), count: 1 }] } }));

  const endpointFields = { endpointId: id, description: 'On-call' };
  await incident((await create({ name: 'Open' })).id);
  const overview = await call<AlertOverview>(200, `${base}/overview`, 'GET', member.cookie);
  expect(overview.capture.map(({ source, state, unknownReason }) => [source, state, unknownReason])).toEqual([
    ['billing', 'unknown', 'unreadable'],
    ['never-reported', 'unknown', 'missing'],
    ['old', 'unknown', 'stale'],
    ['orders', 'critical', null],
  ]);
  expect(overview).toMatchObject({
    rules: { total: 2, firing: 1, unarmed: 1 },
    incidents: { open: 1, unacknowledged: 1, latest: [{ rule: { name: 'Open' } }] },
    delivery: { webhooks: expect.arrayContaining([expect.objectContaining(endpointFields)]), email: { status: 'unknown' } },
  });
  expect(JSON.stringify(overview)).not.toContain('secret-path');

  // Delivery health: a due message nobody sends is a delay, whatever happened before it.
  const long = new Date(Date.now() - 600_000);
  const delivery = { endpointId: id, expiresAt: new Date(Date.now() + 86_400_000) };
  const status = async () =>
    (await call<AlertOverview>(200, `${base}/overview`, 'GET', member.cookie)).delivery.webhooks.find(({ endpointId }) => endpointId === id);
  await prisma.webhookDelivery.deleteMany({ where: { endpointId: id } });
  expect(await status()).toMatchObject({ status: 'unknown', pending: 0, lastSucceededAt: null });
  await prisma.webhookDelivery.create({
    data: {
      ...delivery,
      eventId: 'sent',
      status: 'succeeded',
      nextAttemptAt: null,
      attemptNumber: 1,
      attempts: { create: { number: 1, startedAt: long, status: 'succeeded' } },
    },
  });
  expect(await status()).toMatchObject({ status: 'ok', lastSucceededAt: long.toISOString() });
  await prisma.webhookDelivery.create({ data: { ...delivery, eventId: 'retrying', attemptNumber: 1, nextAttemptAt: new Date(Date.now() + 60_000) } });
  expect(await status()).toMatchObject({ status: 'failing', pending: 1, overdueSince: null });
  await prisma.webhookDelivery.create({ data: { ...delivery, eventId: 'waiting', nextAttemptAt: long } });
  expect(await status()).toMatchObject({ status: 'delayed', pending: 2, overdueSince: long.toISOString() });
}, 60_000);

it('previews a condition on stored events', async () => {
  await ingest(id, [
    { action: 'auth.failed', actor: { id: 'one' } },
    { action: 'auth.failed', actor: { id: 'one' } },
  ]);
  const preview = (query: string) => call<{ value: number | null }>(200, `${base}/preview?${query}`, 'GET', member.cookie);
  // Settled events only: about 15 seconds after they arrive.
  await expect.poll(async () => (await preview('kind=match&q=action:auth.failed')).value, { timeout: 40_000, interval: 2000 }).toBe(2);
  expect(await preview('kind=threshold&groupBy=actor')).toMatchObject({ groups: [{ key: 'one', count: 2 }] });
  expect(await preview('kind=silence&q=action:nothing')).toMatchObject({ value: null });
  expect(await refused(422, `${base}/preview?kind=match&q=(`, 'GET', member.cookie)).toBe('invalid_query');
}, 60_000);
