import { randomUUID } from 'node:crypto';
import { insertEvents, normalizeEvent, purgeProject, setupEventFacts } from '@logbird/clickhouse';
import * as s from '@logbird/contracts';
import { prisma } from '@logbird/database';
import { expect, it } from 'vitest';
import { app } from './app';
import { clickhouse } from './clickhouse';
import { purgeLimit } from './slow-store';

// Each test signs in its own user and owns its workspace and ClickHouse streams, so any one runs alone or in any order.
// Every cleanup purges the workspace audit stream plus only the projects that received events, and sample replacement and
// removal wait on lightweight DELETEs, so all three limits scale on a slow store (#352).
// Shared ClickHouse 26.9.19.9, 2026-12-13, including teardown: workspace 5.6 s, checklist 14.9 s, samples 36.8 s.

const send = (path: string, method = 'GET', body?: unknown, cookie = '') =>
  app.request(path, {
    method,
    headers: { cookie, 'Content-Type': 'application/json', Origin: process.env.APP_URL ?? 'http://localhost:4600' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const ingest = async (secret: string, event: unknown) => {
  const r = await app.request('/v1/events', {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(event),
  });
  expect(r.status, await r.clone().text()).toBe(202);
};

const insertRow = async (projectId: string, input: unknown) => {
  const normalized = normalizeEvent(input, { projectId, receivedAt: new Date() });
  if (!normalized.ok) throw new Error(normalized.reason);
  await insertEvents(clickhouse, [normalized.row]);
};

async function signIn() {
  const email = `setup-${randomUUID()}@example.test`;
  const mailpit = process.env.MAILPIT_URL || 'http://127.0.0.1:8025';
  expect((await send('/api/auth/email-otp/send-verification-otp', 'POST', { email, type: 'sign-in' })).status).toBe(200);
  const mailbox = (await (await fetch(`${mailpit}/api/v1/messages`)).json()) as { messages: { ID: string; To: { Address: string }[] }[] };
  const message = mailbox.messages.find((m) => m.To.some((t) => t.Address === email));
  expect(message).toBeDefined();
  const content = (await (await fetch(`${mailpit}/api/v1/message/${message?.ID}`)).json()) as { Text: string };
  const login = await send('/api/auth/sign-in/email-otp', 'POST', { email, otp: content.Text.match(/\b\d{6}\b/)?.[0] });
  expect(login.status).toBe(200);
  const cookie = login.headers
    .getSetCookie()
    .map((v) => v.split(';')[0])
    .join('; ');
  const request = (path: string, method = 'GET', body?: unknown) => send(path, method, body, cookie);
  const api = async (path: string, method = 'GET', body?: unknown) => {
    const response = await request(path, method, body);
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return response;
  };
  let orgId: string | undefined;
  /** Projects that received ClickHouse rows; the cleanup purges only these and the workspace audit stream. */
  const streams: string[] = [];
  return {
    request,
    api,
    streams,
    workspace: async () => s.workspaceSetupSchema.parse(await (await api('/api/workspace/setup')).json()),
    async createWorkspace() {
      await api('/api/auth/update-user', 'POST', { name: 'Setup Tester' });
      const created = await api('/api/auth/organization/create', 'POST', { name: 'Setup fixture', slug: `setup-${randomUUID()}` });
      orgId = ((await created.json()) as { id: string }).id;
      await api('/api/auth/organization/set-active', 'POST', { organizationId: orgId });
      return orgId;
    },
    async createProject() {
      const created = s.createProjectResponseSchema.parse(await (await api('/api/projects', 'POST', { name: 'Setup fixture' })).json());
      const base = `/api/projects/${created.project.id}`;
      return { created, base, status: async () => s.projectSetupSchema.parse(await (await api(`${base}/setup`)).json()) };
    },
    async cleanup() {
      for (const p of streams) await purgeProject(clickhouse, p);
      if (orgId) {
        await purgeProject(clickhouse, `ws:${orgId}`);
        await prisma.organization.delete({ where: { id: orgId } });
      }
      await prisma.user.deleteMany({ where: { email } });
    },
  };
}

it('real services: workspace setup and retention gating of project reads', purgeLimit(120_000), async () => {
  const session = await signIn();
  const { request, workspace } = session;
  try {
    expect((await workspace()).organizationId).toBeNull();
    const orgId = await session.createWorkspace();
    expect((await workspace()).onboarding.next).toBe('project');
    const p = (await session.createProject()).created.project.id;
    expect((await workspace()).onboarding.next).toBe('first_event');
    // Neither project receives events here, so the cleanup purges only the workspace stream.
    const neighbor = await prisma.project.create({ data: { organizationId: orgId, name: 'Neighbor fixture', slug: randomUUID() } });
    const run = await prisma.retentionRun.create({
      data: {
        projectId: p,
        retentionDays: 30,
        cutoff: new Date(),
        status: 'running',
        startedAt: new Date(Date.now() - 60 * 60_000),
        heartbeatAt: new Date(),
      },
    });
    expect((await request(`/api/projects/${p}/events`)).status).toBe(503);
    const busy = await workspace();
    expect(busy.projects.find((v) => v.projectId === p)?.retentionBusy).toBe(true);
    expect(busy.projects).toHaveLength(2);
    const old = new Date(Date.now() - 11 * 60_000);
    await prisma.retentionRun.update({ where: { id: run.id }, data: { startedAt: old, heartbeatAt: old } });
    expect((await request(`/api/projects/${p}/events`)).status).toBe(200);
    expect(await prisma.retentionRun.findUnique({ where: { id: run.id } })).toMatchObject({ status: 'failed', error: 'abandoned' });
    // A shared worker may consume the recovery retry immediately. Wait for that live run,
    // then prove that an independent last-failed run never blocks its project.
    for (let attempt = 0; ; attempt++) {
      const response = await request(`/api/projects/${p}/events`);
      if (response.status === 200) break;
      expect(response.status).toBe(503);
      expect(attempt).toBeLessThan(240);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await prisma.retentionRun.create({
      data: { projectId: neighbor.id, retentionDays: 30, cutoff: new Date(), status: 'failed', error: 'fixture failure', finishedAt: new Date() },
    });
    expect((await request(`/api/projects/${neighbor.id}/events`)).status).toBe(200);
  } finally {
    await session.cleanup();
  }
});

it('real services: setup checklist for keys, raw envelope coverage, retention, dismissal and invitations', purgeLimit(60_000), async () => {
  const session = await signIn();
  const { api, request, workspace } = session;
  try {
    const orgId = await session.createWorkspace();
    const { created, base, status } = await session.createProject();
    session.streams.push(created.project.id);
    let state = await status();
    expect(state.progress.done).toBe(1);
    expect(state.nextStep).toBe('first_event');
    expect(state.ingest.firstEventAt).toBeNull();
    expect((await workspace()).onboarding.next).toBe('first_event');
    await api(`${base}/keys/${created.ingestKey.key.id}`, 'DELETE');
    expect((await status()).progress.done).toBe(0);
    const key = s.createApiKeyResponseSchema.parse(await (await api(`${base}/keys`, 'POST', { name: 'Fixture ingest', kind: 'ingest' })).json());
    await api(`${base}/keys`, 'POST', { name: 'Fixture read', kind: 'read' });
    expect((await status()).readKeys.active).toBe(1);
    // A console test event proves the pipeline (first event) but completes none of the integration steps.
    await api(`${base}/test-event`, 'POST');
    state = await status();
    expect(state.ingest.firstEvent?.action).toBe('sample.record.updated');
    expect(state.ingest.firstEvent?.source).toBe(s.CONSOLE_TEST_EVENT_SOURCE);
    expect(state.steps.find((step) => step.id === 'first_event')?.status).toBe('done');
    for (const id of ['envelope', 'operation_id'] as const) expect(state.steps.find((step) => step.id === id)?.status).not.toBe('done');
    // Nothing from the integration yet: "keep events flowing" is still to do, not "needs attention".
    expect(state.steps.find((step) => step.id === 'recent_events')?.status).toBe('todo');
    expect(state.ingest.lastEventAt).toBeNull();
    expect(state.ingest.eventsLast24h).toBe(0);
    expect(state.envelope.sampledEvents).toBe(0);
    expect(state.operations.eventsWithOperationId).toBe(0);
    await ingest(key.secret, { action: 'x' });
    state = await status();
    // The test event stays the project's first event; the integration's own events now count.
    expect(state.ingest.firstEvent?.action).toBe('sample.record.updated');
    expect(state.ingest.eventsLast24h).toBe(1);
    expect(state.steps.find((step) => step.id === 'recent_events')?.status).toBe('done');
    expect(state.steps.find((step) => step.id === 'envelope')?.status).toBe('attention');
    expect(state.envelope.fields.every((f) => f.coverage === 0)).toBe(true);
    await ingest(key.secret, {
      action: 'reservation.created',
      occurredAt: new Date().toISOString(),
      outcome: 'success',
      actor: { id: 'fixture-user', type: 'user' },
      tenant: { id: 'fixture-tenant' },
      executor: { type: 'api' },
      targets: [{ id: 'fixture-reservation', type: 'reservation' }],
      context: { operationId: 'fixture-operation' },
      description: 'Created fictional reservation',
    });
    state = await status();
    expect(state.envelope.fields.every((f) => f.coverage === 0.5)).toBe(true);
    expect(state.operations.coverage).toBe(0.5);
    // timestamp is not an accepted occurredAt alias in the current normalizer.
    await ingest(key.secret, { action: 'alias', timestamp: new Date().toISOString() });
    expect((await status()).envelope.fields.find((f) => f.field === 'occurredAt')?.coverage).toBeCloseTo(1 / 3);
    expect((await request(base, 'PATCH', { retentionDays: 7 })).status).toBe(422);
    expect((await status()).retention.reviewedAt).toBeNull();
    await api(base, 'PATCH', { retentionDays: 180 });
    expect((await status()).retention.reviewedAt).not.toBeNull();
    await api(base, 'PATCH', { retentionReviewed: true, setupDismissed: true });
    state = await status();
    expect(state.retention.reviewedAt).not.toBeNull();
    expect(state.dismissedAt).not.toBeNull();
    await api(base, 'PATCH', { setupDismissed: false });
    expect((await status()).dismissedAt).toBeNull();
    await api('/api/auth/organization/invite-member', 'POST', {
      email: `invited-${randomUUID()}@example.test`,
      role: 'member',
      organizationId: orgId,
    });
    state = await status();
    expect(state.team.pendingInvitations).toBe(1);
    expect(state.steps.find((step) => step.id === 'teammate')?.status).toBe('done');
    expect((await workspace()).onboarding.next).toBeNull();
    expect((await send(`${base}/setup`)).status).toBe(401);
    const openapi = (await (await api('/openapi.json')).json()) as { paths: Record<string, unknown> };
    expect(openapi.paths['/api/projects/{projectId}/setup']).toBeDefined();
  } finally {
    await session.cleanup();
  }
});

it('real services: sample data replaces and removes only samples, and setup facts stay per project', purgeLimit(120_000), async () => {
  const session = await signIn();
  const { api } = session;
  try {
    const orgId = await session.createWorkspace();
    const { created, base, status } = await session.createProject();
    const p = created.project.id;
    session.streams.push(p);
    const neighbor = await prisma.project.create({ data: { organizationId: orgId, name: 'Neighbor fixture', slug: randomUUID() } });
    session.streams.push(neighbor.id);
    await insertRow(neighbor.id, { action: 'neighbor.sample', source: 'logbird-sample' });
    await insertRow(p, { action: 'legacy.sample', source: 'logbird-sample' });
    expect((await status()).ingest.sampleEvents).toBe(1);
    expect((await api(`${base}/sample-data`, 'POST')).status).toBe(200);
    let state = await status();
    expect(state.ingest.sampleEvents).toBe(2000);
    expect(state.ingest.firstEventAt).toBeNull();
    expect(state.steps.find((step) => step.id === 'first_event')?.status).toBe('attention');
    // Replacing and then removing samples must not damage real events or the rollups built from them.
    await api(`${base}/test-event`, 'POST');
    await ingest(created.ingestKey.secret, { action: 'reservation.created', actor: { id: 'fixture-user', type: 'user' } });
    await api(`${base}/sample-data`, 'POST');
    expect((await status()).ingest.sampleEvents).toBe(2000);
    await api(`${base}/sample-data`, 'DELETE');
    state = await status();
    expect(state.ingest.sampleEvents).toBe(0);
    expect(state.ingest.firstEvent?.action).toBe('sample.record.updated');
    expect(state.ingest.eventsLast24h).toBe(1);
    expect((await setupEventFacts(clickhouse, neighbor.id)).sampleEvents).toBe(1);
    const fields = s.fieldsResponseSchema.parse(await (await api(`${base}/fields`)).json());
    expect(fields.data.some((f) => f.key === 'attr.metadata.channel')).toBe(false);
    const entities = s.entityListResponseSchema.parse(await (await api(`${base}/entities?kind=actor`)).json());
    // The console test event's actor (the signed-in tester) is a real actor too; sample data adds none.
    expect(entities.data.map((e) => e.id).sort()).toEqual([state.ingest.firstEvent?.actor?.id, 'fixture-user'].sort());
    // A backdated occurrence in the neighbor counts by arrival time there and never in this project.
    await insertRow(neighbor.id, { action: 'backdated', occurredAt: '2020-01-01T00:00:00Z' });
    expect((await setupEventFacts(clickhouse, neighbor.id)).eventsLast24h).toBe(1);
    expect((await status()).ingest.eventsLast24h).toBe(1);
  } finally {
    await session.cleanup();
  }
});
