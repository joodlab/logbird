import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ExportManifest, evidenceRequestSchema } from '@logbird/contracts';
import { auditNamespace, closeProjectLocks, openScheduledEvidenceRequests, prisma } from '@logbird/database';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { verifyExport } from '../../../packages/evidence/verify-export.mjs';
import { app } from './app';
import { type EvidenceFixture, evidenceFixture, type Person } from './evidence-fixture';
import { slowStore } from './slow-store';

// A key made for this run only. The app reads it when it loads, so it is set before the imports above run.
await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  process.env.LOGBIRD_INTEGRITY_SIGNING_KEY = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
});

const DAY = 86_400_000;
const range = { from: new Date(Date.now() - DAY).toISOString(), to: new Date(Date.now() + 60_000).toISOString() };
let f: EvidenceFixture;
let owner: Person;
let second: Person;
let admin: Person;
let member: Person;
let dir: string;
let keyText: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'logbird-evidence-'));
  f = await evidenceFixture(['owner', 'owner', 'admin', 'member']);
  [owner, second, admin, member] = f.people as [Person, Person, Person, Person];
  await f.add({ id: 'e1', tenant: { id: 'biz_5' }, context: { ip: '203.0.113.7' } });
  await f.add({ id: 'e2', tenant: { id: 'biz_5' }, impersonator: { id: 'usr_support', name: 'Support' } });
  await f.add({ id: 'e3', tenant: { id: 'biz_6' } });
  keyText = await (await app.request('/v1/integrity/keys')).text();
}, 120_000);
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await f?.cleanup();
  await closeProjectLocks();
}, slowStore(120_000));

const params = (extra: object) => new URLSearchParams({ ...range, ...extra });
async function verified(text: string, response: Response) {
  expect(response.status).toBe(200);
  const manifestText = await response.text();
  const exportPath = join(dir, 'export');
  await writeFile(exportPath, text);
  const result = await verifyExport({ exportPath, manifestText, keyText });
  expect(result.problems).toEqual([]);
  // The same download with one event changed must not pass.
  expect(text).toContain('booking.created');
  await writeFile(exportPath, text.replace('booking.created', 'booking.deleted'));
  expect((await verifyExport({ exportPath, manifestText, keyText })).ok).toBe(false);
  return { manifest: result.manifest as ExportManifest, impersonated: result.impersonated };
}
const manifestOf = (person: Person, exportId: string) => f.console(person, `/api/workspace/exports/${exportId}/manifest`);
const code = async (response: Response) => [response.status, (await response.json()).error.code];

it('signs what a console export streamed, and the offline verifier accepts exactly that file', async () => {
  for (const format of ['jsonl-evidence', 'jsonl', 'csv']) {
    const file = await f.download(await f.call(owner, `/export?${params({ format })}`));
    expect(file.status).toBe(200);
    const { manifest, impersonated } = await verified(file.text, await manifestOf(member, file.exportId));
    expect(manifest).toMatchObject({
      exportId: file.exportId,
      workspaceId: f.org,
      projectId: f.project,
      format,
      file: { rows: 3 },
      range,
      query: { lang: 'query', text: '' },
      scope: null,
      masks: [],
      requestedBy: { type: 'user', id: owner.id, impersonator: null, viewerTokenId: null },
      approval: null,
      coverage: { retentionDays: 90 },
    });
    expect(impersonated).toBe(format === 'csv' ? null : 1);
  }
});

it('signs the scope and masks of a scoped key and a viewer token, and shows the manifest to that caller only', async () => {
  const key = await f.readKey({ tenantId: 'biz_5', mask: ['ip'] });
  const other = await f.readKey();
  const mint = async () => {
    const response = await f.v1(key.secret, '/viewer-tokens', 'POST', { scope: { tenantId: 'biz_5', mask: ['ip'] } });
    expect(response.status).toBe(201);
    return (await response.json()).token as string;
  };
  const token = await mint();
  for (const secret of [key.secret, token]) {
    const file = await f.download(await f.v1(secret, `/export?${params({ format: 'jsonl' })}`));
    expect(file.text).not.toContain('203.0.113.7');
    const path = `/exports/${file.exportId}/manifest`;
    const { manifest } = await verified(file.text, await f.v1(secret, path));
    expect(manifest).toMatchObject({
      file: { rows: 2 },
      scope: { tenantId: 'biz_5', mask: ['ip'] },
      masks: ['ip'],
      requestedBy: { type: 'api_key', id: key.id },
    });
    expect(manifest.requestedBy.viewerTokenId === null).toBe(secret === key.secret);
    expect(manifest.coverage.limits).toEqual(expect.arrayContaining(['scoped', 'masked', 'normalized_only']));
    for (const stranger of [other.secret, await mint(), secret === token ? key.secret : token])
      expect(await code(await f.v1(stranger, path))).toEqual([404, 'not_found']);
  }
});

it('has no manifest before completion is recorded, for a failed export, or for an unknown one', async () => {
  const outcome = (id: string, data: object) =>
    prisma.auditOutbox.create({
      data: { id: `${id}-outcome`, namespace: auditNamespace(), stream: `ws:${f.org}`, payload: { action: 'export.outcome_unknown' }, ...data },
    });
  const [pending, failed, old] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await outcome(pending, { confirmedAt: null });
  await outcome(failed, { confirmedAt: new Date(), payload: { action: 'export.failed' } });
  await outcome(old, { confirmedAt: new Date(), payload: { action: 'export.completed' } });
  expect(await code(await manifestOf(owner, pending))).toEqual([409, 'export_pending']);
  expect(await code(await manifestOf(owner, failed))).toEqual([409, 'export_not_completed']);
  expect(await code(await manifestOf(owner, old))).toEqual([404, 'manifest_unavailable']);
  expect(await code(await manifestOf(owner, crypto.randomUUID()))).toEqual([404, 'not_found']);
  await prisma.auditOutbox.deleteMany({ where: { id: { in: [pending, failed, old].map((id) => `${id}-outcome`) } } });
});

const ask = async (person: Person, extra: object = {}) => {
  const response = await f.call(person, '/evidence-requests', 'POST', {
    ...range,
    format: 'jsonl-evidence',
    q: 'tenant:biz_5',
    reason: 'Case 1184',
    ...extra,
  });
  expect(response.status).toBe(201);
  return evidenceRequestSchema.parse(await response.json());
};
const decide = (person: Person, id: string, decision: string) => f.call(person, `/evidence-requests/${id}/${decision}`, 'POST', {});

it('requires approval on every export surface once enabled, and puts both people in the manifest', async () => {
  const key = await f.readKey();
  const placed = await f.call(admin, '/safeguards', 'POST', { kind: 'export_approval', reason: 'Two people for every export' });
  expect(placed.status).toBe(201);
  const safeguard = await placed.json();
  const recorded = async () => (await f.audited()).filter((action) => /^export\.(?!request\.)/.test(action)).length;
  try {
    const before = await recorded();
    for (const format of ['csv', 'jsonl', 'jsonl-evidence']) {
      expect(await code(await f.call(owner, `/export?${params({ format })}`))).toEqual([403, 'export_approval_required']);
      expect(await code(await f.v1(key.secret, `/export?${params({ format })}`))).toEqual([403, 'export_approval_required']);
    }
    // A server from before approval checks nothing, but it reserves a lease before it reads or sends an event.
    const lease = {
      namespace: auditNamespace(),
      userId: owner.id,
      workspaceId: f.org,
      projectId: f.project,
      expiresAt: new Date(Date.now() + 60_000),
    };
    const reserve = (data: object) => prisma.exportLease.create({ data: { ...lease, id: crypto.randomUUID(), ...data } });
    await expect(reserve({})).rejects.toThrow(/logbird_export_approval/);
    // Refused at admission: not an export, so no activity record, like export_busy.
    expect(await recorded()).toBe(before);
    const request = await ask(admin);
    expect(await code(await f.call(admin, `/evidence-requests/${request.id}/export`))).toEqual([409, 'evidence_request_not_approved']);
    expect(await code(await decide(admin, request.id, 'approve'))).toEqual([403, 'second_person_required']);
    expect(await code(await decide(member, request.id, 'approve'))).toEqual([403, 'forbidden']);
    await expect(reserve({ evidenceRequestId: request.id })).rejects.toThrow(/logbird_export_approval/);
    // Two approvals at once: one counts.
    const decisions = await Promise.all([decide(owner, request.id, 'approve'), decide(second, request.id, 'approve')]);
    expect(decisions.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await code(await f.call(owner, `/evidence-requests/${request.id}/export`))).toEqual([403, 'forbidden']);
    // The pinned request decides what is exported; parameters added to the URL do nothing.
    const file = await f.download(await f.call(admin, `/evidence-requests/${request.id}/export?format=csv&q=`));
    const { manifest } = await verified(file.text, await manifestOf(admin, file.exportId));
    expect(manifest).toMatchObject({
      format: 'jsonl-evidence',
      file: { rows: 2 },
      query: { text: 'tenant:biz_5' },
      requestedBy: { id: admin.id },
      approval: { requestId: request.id, reason: 'Case 1184', requestedBy: { id: admin.id }, scheduleId: null },
    });
    expect([owner.id, second.id]).toContain(manifest.approval?.approvedBy.id);
    const listed = (await (await f.call(member, '/evidence-requests')).json()).data.find((r: { id: string }) => r.id === request.id);
    expect(listed).toMatchObject({ status: 'approved', lastExportId: file.exportId });
    // An approval ends: by expiry, or when it is canceled.
    await prisma.evidenceRequest.update({ where: { id: request.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await code(await f.call(admin, `/evidence-requests/${request.id}/export`))).toEqual([409, 'evidence_request_not_approved']);
    const withdrawn = await ask(member);
    expect((await decide(owner, withdrawn.id, 'approve')).status).toBe(200);
    expect((await decide(owner, withdrawn.id, 'cancel')).status).toBe(200);
    expect(await code(await f.call(member, `/evidence-requests/${withdrawn.id}/export`))).toEqual([409, 'evidence_request_not_approved']);
    const refused = await ask(member);
    expect((await decide(owner, refused.id, 'reject')).status).toBe(200);
    expect(await code(await decide(second, refused.id, 'approve'))).toEqual([409, 'already_decided']);
  } finally {
    await prisma.projectSafeguard.delete({ where: { id: safeguard.id } });
  }
  expect((await f.download(await f.call(owner, `/export?${params({ format: 'csv' })}`))).status).toBe(200);
  expect(await f.audited()).toEqual(
    expect.arrayContaining([
      'project.safeguard.placed',
      'export.request.created',
      'export.request.approved',
      'export.request.rejected',
      'export.request.canceled',
    ]),
  );
});

it('keeps the two-person rule in the database for a decision written by other code', async () => {
  const request = await ask(admin);
  await expect(
    prisma.evidenceRequest.update({
      where: { id: request.id },
      data: { status: 'approved', decidedById: admin.id, decidedAt: new Date(), expiresAt: new Date(Date.now() + DAY) },
    }),
  ).rejects.toThrow();
});

it('refuses a request whose filter or range is invalid', async () => {
  const bad = (body: object) => f.call(member, '/evidence-requests', 'POST', { ...range, format: 'csv', reason: 'Case 1184', ...body });
  expect((await bad({ from: range.to, to: range.from })).status).toBe(422);
  expect((await bad({ q: 'nosuchfield((' })).status).toBe(422);
  expect((await bad({ lang: 'sql' })).status).toBe(422);
});

it('opens one pending request per ended period, approved by nobody, and stops when its creator leaves', async () => {
  const create = async (person: Person) => {
    const response = await f.call(person, '/evidence-schedules', 'POST', { cadence: 'daily', format: 'jsonl', reason: 'Daily evidence' });
    expect(response.status).toBe(201);
    return response.json();
  };
  expect(await code(await f.call(member, '/evidence-schedules', 'POST', { cadence: 'daily', format: 'jsonl', reason: 'Daily evidence' }))).toEqual([
    403,
    'forbidden',
  ]);
  const schedule = await create(admin);
  const due = new Date(schedule.nextRunAt);
  const mine = () => prisma.evidenceRequest.findMany({ where: { scheduleId: schedule.id }, orderBy: { from: 'asc' } });
  await openScheduledEvidenceRequests(new Date(due.getTime() - 1));
  expect(await mine()).toEqual([]);
  // Several workers at the same minute.
  await Promise.all([1, 2, 3].map(() => openScheduledEvidenceRequests(due)));
  const [request, ...more] = await mine();
  expect(more).toEqual([]);
  expect(request).toMatchObject({ status: 'pending', requestedById: admin.id, from: new Date(due.getTime() - DAY), to: due, decidedById: null });
  expect(await code(await decide(admin, request?.id ?? '', 'approve'))).toEqual([403, 'second_person_required']);
  expect((await decide(owner, request?.id ?? '', 'approve')).status).toBe(200);
  await prisma.member.deleteMany({ where: { organizationId: f.org, userId: admin.id } });
  await openScheduledEvidenceRequests(new Date(due.getTime() + DAY));
  expect(await mine()).toHaveLength(1);
  const [listed] = (await (await f.call(owner, '/evidence-schedules')).json()).data;
  expect(listed).toMatchObject({ nextRunAt: null, disabledReason: 'owner_left' });
  expect((await f.call(owner, `/evidence-schedules/${schedule.id}`, 'DELETE')).status).toBe(204);
  expect(await mine()).toHaveLength(1);
});
