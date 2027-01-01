import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { workspaceExportManifestSchema, WORKSPACE_EXPORT_EXCLUDED_HEADER } from '@logbird/contracts';
import { auditNamespace, closeProjectLocks, prisma, withProjectLock } from '@logbird/database';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { app } from './app';
import { purgeProjectEvents } from './clickhouse';
import { type EvidenceFixture, evidenceFixture, type Person } from './evidence-fixture';
import { drainExportAudits } from './export-stream';
import { ingest } from './ingest';
import { slowStore } from './slow-store';
import { drainTestAudit } from './test-audit';

vi.hoisted(() => {
  process.env.AUTH_RATE_LIMIT_PER_MINUTE = '10000';
});
const PATH = '/api/workspace/export';
let f: EvidenceFixture;
let owner: Person;
let extra: string[] = [];
beforeEach(async () => {
  f = await evidenceFixture(['owner', 'owner', 'admin', 'member']);
  owner = f.people[0] as Person;
}, 60_000);
afterEach(async () => {
  for (const id of extra) await withProjectLock(id, () => purgeProjectEvents(id));
  extra = [];
  await f.cleanup();
}, slowStore(120_000));
afterAll(closeProjectLocks);

async function addProject(name: string, purge = true) {
  const id = `qa-export-${randomUUID()}`;
  await prisma.project.create({ data: { id, organizationId: f.org, name, slug: id, retentionDays: 90 } });
  if (purge) extra.push(id);
  return id;
}
/** Random text, so that compression cannot hide how much was produced ahead of the client. */
const fill = async (project: string, events = 800) => {
  for (let start = 0; start < events; start += 200)
    await ingest(
      project,
      Array.from({ length: 200 }, (_, i) => ({
        id: `big-${start + i}`,
        action: 'file.stored',
        metadata: { blob: randomBytes(12_000).toString('base64') },
      })),
    );
};
/** Reads a ZIP through its central directory, as an archive tool does. */
function unzip(zip: Buffer) {
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06'));
  expect(end, 'complete archive').toBeGreaterThan(0);
  const files: Record<string, string> = {};
  let at = zip.readUInt32LE(end + 16);
  for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const data = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    files[zip.toString('utf8', at + 46, at + 46 + nameLength)] = inflateRawSync(zip.subarray(data, data + zip.readUInt32LE(at + 20))).toString();
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return files;
}
async function archive(response: Response) {
  expect(response.status).toBe(200);
  const files = unzip(Buffer.from(await response.arrayBuffer()));
  await drainExportAudits();
  return { files, manifest: workspaceExportManifestSchema.parse(JSON.parse(files['manifest.json'] ?? 'null')) };
}
const rows = (text = '') =>
  text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const leases = () => prisma.exportLease.count({ where: { workspaceId: f.org } });
const readingProject = () => prisma.exportLease.count({ where: { projectId: f.project } });
const outcomes = async () =>
  (await prisma.auditOutbox.findMany({ where: { stream: `ws:${f.org}`, id: { endsWith: '-outcome' } } })).map((row) => {
    const { action, metadata } = row.payload as {
      action: string;
      metadata: { workspaceExportId?: string; export: { projectId: string; reason?: string } };
    };
    return { action, project: metadata.export.projectId, reason: metadata.export.reason, batch: metadata.workspaceExportId };
  });
const failure = async (response: Response) => [response.status, (await response.json()).error.code];
/** Leaves the body unread past its buffers, then returns a function that reads the rest. */
async function startReading(response: Response) {
  expect(response.status).toBe(200);
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  await reader.read();
  return {
    cancel: () => reader.cancel(),
    rest: async () => {
      while (!(await reader.read()).done);
    },
  };
}

it('exports every project, settings, members and activity of this workspace, and nothing it must not', async () => {
  const restricted = await addProject('Needs approval');
  const other = await evidenceFixture(['owner']);
  try {
    const key = await f.readKey();
    await f.add({ id: 'kept', metadata: { amount: 12 } });
    // Older than the default 24-hour window of a project export.
    await f.add({ id: 'older', occurredAt: new Date(Date.now() - 40 * 86_400_000).toISOString() });
    await ingest(restricted, { id: 'withheld', action: 'booking.created' });
    await other.add({ id: 'foreign', action: 'foreign.marker' });
    const view = { name: 'Bookings', description: null, state: { q: 'action:booking.*' } };
    expect((await f.call(owner, '/views', 'POST', view)).status).toBe(201);
    const safeguard = { kind: 'export_approval', reason: 'Two people for every export' };
    expect((await f.console(owner, `/api/projects/${restricted}/safeguards`, 'POST', safeguard)).status).toBe(201);

    await drainTestAudit(f.org);

    const response = await f.console(owner, PATH);
    expect(response.headers.get(WORKSPACE_EXPORT_EXCLUDED_HEADER)).toBe('1');
    const { files, manifest } = await archive(response);
    const events = `projects/${f.project}/events.jsonl`;
    expect(Object.keys(files)).toEqual([
      'activity.jsonl',
      'workspace.json',
      `projects/${f.project}/project.json`,
      events,
      `projects/${restricted}/project.json`,
      'manifest.json',
    ]);
    expect(rows(files[events]).map((row) => [row.event.id, row.payload.metadata])).toEqual([
      ['older', undefined],
      ['kept', { amount: 12 }],
    ]);
    expect(JSON.parse(files['workspace.json'] ?? '').members.map((m: { role: string }) => m.role)).toEqual(['owner', 'owner', 'admin', 'member']);
    expect(JSON.parse(files[`projects/${f.project}/project.json`] ?? '')).toMatchObject({
      project: { id: f.project, retentionDays: 90 },
      savedViews: [view],
    });
    expect(manifest.excludedProjects).toEqual([{ id: restricted, name: 'Needs approval', reason: 'export_approval_required' }]);
    for (const file of manifest.eventFiles) {
      const text = files[file.path] ?? '';
      expect(file).toMatchObject({
        rows: rows(text).length,
        bytes: Buffer.byteLength(text),
        sha256: createHash('sha256').update(text).digest('hex'),
      });
      const status = await f.console(owner, `/api/workspace/exports/${file.exportId}`);
      expect(await status.json()).toMatchObject({ state: 'completed' });
    }
    expect(rows(files['activity.jsonl']).map((row) => row.event.action)).toContain('project.safeguard.placed');

    const everything = Object.values(files).join('\n');
    const { hash } = await prisma.apiKey.findUniqueOrThrow({ where: { id: key.id } });
    const sessions = await prisma.session.findMany({ where: { userId: { in: f.people.map((p) => p.id) } } });
    for (const secret of [key.secret, hash, ...sessions.map((session) => session.token), 'foreign.marker', other.org, other.project, 'withheld'])
      expect(everything.includes(secret), secret.slice(0, 8)).toBe(false);
    expect((await outcomes()).map((o) => [o.action, o.project, o.batch])).toEqual(
      expect.arrayContaining([`ws:${f.org}`, f.project].map((project) => ['export.completed', project, manifest.workspaceExportId])),
    );
    expect(await leases()).toBe(0);
  } finally {
    await other.cleanup();
  }
});

it('only an owner with a session can start one, and not while the workspace is being deleted', async () => {
  for (const person of f.people.slice(2)) expect(await failure(await f.console(person, PATH))).toEqual([403, 'forbidden']);
  const masked = await f.readKey({ tenantId: 'biz_1', mask: ['actor_email'] });
  const bearer = await app.request(PATH, { headers: { Authorization: `Bearer ${masked.secret}` } });
  expect(await failure(bearer)).toEqual([401, 'unauthorized']);
  expect((await f.console(owner, PATH, 'HEAD')).status).toBe(405);
  await prisma.organization.update({ where: { id: f.org }, data: { deletionRequestedAt: new Date() } });
  expect(await failure(await f.console(owner, PATH))).toEqual([409, 'workspace_deleting']);
  await prisma.organization.update({ where: { id: f.org }, data: { deletionRequestedAt: null } });
  expect(await outcomes()).toEqual([]);
});

const losses: [string, () => Promise<unknown>][] = [
  ['losing the owner role', () => prisma.member.updateMany({ where: { organizationId: f.org, userId: owner.id }, data: { role: 'admin' } })],
  ['leaving the workspace', () => prisma.member.deleteMany({ where: { organizationId: f.org, userId: owner.id } })],
  ['signing out', () => prisma.session.deleteMany({ where: { userId: owner.id } })],
];
it.each(losses)('%s ends a download in progress', async (_, lose) => {
  await fill(f.project);
  const download = await startReading(await f.console(owner, PATH));
  await expect.poll(readingProject, { timeout: 20_000 }).toBe(1);
  await lose();
  await expect(download.rest()).rejects.toThrow();
  await drainExportAudits();
  expect(await outcomes()).toContainEqual(expect.objectContaining({ action: 'export.failed', project: f.project, reason: 'access_revoked' }));
  expect(await leases()).toBe(0);
});

it('waits for the client instead of buffering, runs one at a time, and canceling frees its capacity', async () => {
  await fill(f.project);
  const download = await startReading(await f.console(owner, PATH));
  await expect.poll(readingProject, { timeout: 20_000 }).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  // About 13 MB are stored. An unread download must not get to the end of them.
  expect((await outcomes()).filter((o) => o.project === f.project && o.action === 'export.completed')).toEqual([]);
  expect(await failure(await f.console(owner, PATH))).toEqual([429, 'export_busy']);
  await download.cancel();
  await expect.poll(leases, { timeout: 20_000 }).toBe(0);
  await drainExportAudits();
  expect(await outcomes()).toContainEqual(expect.objectContaining({ action: 'export.failed', project: f.project, reason: 'client_aborted' }));
});

it('fails instead of finishing when retention changes a project that was being read', async () => {
  await fill(f.project);
  const download = await startReading(await f.console(owner, PATH));
  await expect.poll(readingProject, { timeout: 20_000 }).toBe(1);
  await prisma.project.update({ where: { id: f.project }, data: { exportGeneration: { increment: 1 } } });
  await expect(download.rest()).rejects.toThrow();
  await drainExportAudits();
  expect(await outcomes()).toContainEqual(expect.objectContaining({ action: 'export.failed', project: f.project, reason: 'membership_changed' }));
});

it('waits for capacity between files', async () => {
  await f.add({ id: 'kept' });
  // Another workspace's SQL export holds both slots, but only once the first file was admitted.
  const response = await f.console(owner, PATH);
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + 60_000);
  await prisma.exportLease.create({
    data: { id, namespace: auditNamespace(), userId: 'other', workspaceId: 'other', projectId: 'other', expiresAt, weight: 2 },
  });
  const release = setTimeout(() => void prisma.exportLease.delete({ where: { id } }), 3000);
  try {
    const { manifest } = await archive(response);
    expect(manifest.eventFiles).toHaveLength(2);
  } finally {
    clearTimeout(release);
    await prisma.exportLease.deleteMany({ where: { id } });
  }
});

it('does not leave its two-hour timer running when it cannot start', async () => {
  const started = vi.spyOn(globalThis, 'setTimeout');
  const cleared = vi.spyOn(globalThis, 'clearTimeout');
  const running = () => {
    const ended = new Set(cleared.mock.calls.map(([timer]) => timer as unknown));
    return started.mock.results.filter((result, i) => started.mock.calls[i]?.[1] === 2 * 3_600_000 && !ended.has(result.value)).length;
  };
  const lookup = vi.spyOn(prisma.project, 'count').mockRejectedValueOnce(new Error('database unavailable'));
  const id = randomUUID();
  try {
    expect((await f.console(owner, PATH)).status).toBe(500);
    expect(lookup).toHaveBeenCalledOnce();
    expect(running()).toBe(0);
    const expiresAt = new Date(Date.now() + 60_000);
    await prisma.exportLease.create({
      data: { id, namespace: auditNamespace(), userId: 'other', workspaceId: 'other', projectId: 'other', expiresAt, weight: 2 },
    });
    expect(await failure(await f.console(owner, PATH))).toEqual([429, 'export_busy']);
    expect(started.mock.calls.filter(([, ms]) => ms === 2 * 3_600_000)).toHaveLength(1);
    expect(running()).toBe(0);
  } finally {
    vi.restoreAllMocks();
    await prisma.exportLease.deleteMany({ where: { id } });
  }
});

it('exports a workspace with many projects, one file at a time', async () => {
  const ids: string[] = [];
  for (let n = 0; n < 40; n++) ids.push(await addProject(`Project ${n}`, false));
  const { files, manifest } = await archive(await f.console(owner, PATH));
  // Activity, the fixture's own project and the 40 above.
  expect(manifest.eventFiles).toHaveLength(42);
  for (const id of ids) expect(files[`projects/${id}/events.jsonl`]).toBe('');
  expect(await leases()).toBe(0);
});
