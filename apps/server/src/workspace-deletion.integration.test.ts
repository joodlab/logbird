import { randomUUID } from 'node:crypto';
import { CLICKHOUSE_PLAIN_READ } from '@logbird/clickhouse';
import { workspaceDeletionSchema } from '@logbird/contracts';
import { isWorkspaceDeletingError, prisma, storeAuditEvent, withProjectLock } from '@logbird/database';
import { afterEach, expect, it, vi } from 'vitest';
import { maintenanceClickhouse, purgeProjectEvents } from './clickhouse';
import { type EvidenceFixture, evidenceFixture, type Person } from './evidence-fixture';
import { ingest } from './ingest';
import { generateApiKey } from './keys';
import { projectScopedTables, quoteIdentifier } from './project-emptiness';
import { drainTestAudit } from './test-audit';
import { requestWorkspaceDeletion, runWorkspaceDeletion } from './workspace-deletion';

vi.hoisted(() => {
  process.env.AUTH_RATE_LIMIT_PER_MINUTE = '10000';
});

const fixtures: EvidenceFixture[] = [];
const bare: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  const organizations = [...fixtures.map((f) => f.org), ...bare];
  // The fixture cleans up its own project; these tests add more.
  const left = await prisma.project.findMany({ where: { organizationId: { in: organizations } }, select: { id: true } });
  await prisma.projectSafeguard.deleteMany({ where: { projectId: { in: left.map((p) => p.id) } } });
  for (const { id } of left) await withProjectLock(id, () => purgeProjectEvents(id));
  for (const f of fixtures.splice(0)) await f.cleanup();
  await prisma.organization.deleteMany({ where: { id: { in: bare.splice(0) } } });
  await prisma.workspaceDeletion.deleteMany({ where: { organizationId: { in: organizations } } });
});

async function workspace(roles: Parameters<typeof evidenceFixture>[0] = ['owner']) {
  const f = await evidenceFixture(roles);
  fixtures.push(f);
  const owner = f.people[0] as Person;
  return { ...f, owner, request: (person: Person, confirm?: string) => f.console(person, '/api/workspace/deletion', 'POST', { confirm }) };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

/** Rows stored for these ids in every project-scoped table, including ones a pending DELETE hides. */
async function stored(...ids: string[]) {
  let total = 0;
  for (const table of await projectScopedTables(maintenanceClickhouse)) {
    const result = await maintenanceClickhouse.query({
      query: `SELECT count() AS n FROM ${quoteIdentifier(table)} WHERE project_id IN {ids:Array(String)}`,
      query_params: { ids },
      format: 'JSONEachRow',
      clickhouse_settings: CLICKHOUSE_PLAIN_READ,
    });
    total += Number((await result.json<{ n: string }>())[0]?.n);
  }
  return total;
}
async function secondProject(f: Workspace) {
  const response = await f.console(f.owner, '/api/projects', 'POST', { name: 'QA Second', retentionDays: 90 });
  expect(response.status).toBe(201);
  const { project, ingestKey } = (await response.json()) as { project: { id: string }; ingestKey: { secret: string } };
  await ingest(project.id, { action: 'invoice.created', actor: { id: 'usr_sami' } });
  return { id: project.id, secret: ingestKey.secret };
}
const accepted = async (response: Response) => {
  expect(response.status).toBe(202);
  return workspaceDeletionSchema.parse(await response.json());
};
const refusal = async (response: Response) => ({ status: response.status, code: (await response.json()).error?.code as string });
const makeDue = (id: string) => prisma.workspaceDeletion.update({ where: { id }, data: { nextAttemptAt: new Date(0) } });
/** Fails every ClickHouse DELETE of one project id, as a timeout: the outcome is unknown. */
function failDeletes(projectId: string) {
  const command = maintenanceClickhouse.command.bind(maintenanceClickhouse);
  return vi.spyOn(maintenanceClickhouse, 'command').mockImplementation((params) => {
    if (params.query.startsWith('DELETE') && params.query_params?.p === projectId)
      return Promise.reject(Object.assign(new Error('fictional timeout'), { code: '159' }));
    return command(params);
  });
}

it('needs an owner of the workspace and its exact slug, and changes nothing otherwise', async () => {
  const f = await workspace(['owner', 'admin', 'member']);
  const [owner, admin, member] = f.people as [Person, Person, Person];
  await f.readKey();
  for (const person of [admin, member]) expect(await refusal(await f.request(person, f.org))).toEqual({ status: 403, code: 'forbidden' });
  for (const confirm of [undefined, '', `${f.org} `, 'QA Evidence'])
    expect(await refusal(await f.request(owner, confirm))).toEqual({ status: 422, code: 'confirmation_required' });
  const outsider = await workspace();
  await prisma.session.updateMany({ where: { userId: outsider.owner.id }, data: { activeOrganizationId: f.org } });
  expect(await refusal(await outsider.request(outsider.owner, f.org))).toEqual({ status: 403, code: 'forbidden' });
  // The library's own endpoint, which would leave every event behind, stays closed.
  expect((await f.console(owner, '/api/auth/organization/delete', 'POST', { organizationId: f.org })).status).toBe(404);

  expect((await prisma.organization.findUniqueOrThrow({ where: { id: f.org } })).deletionRequestedAt).toBeNull();
  expect(await prisma.workspaceDeletion.count({ where: { organizationId: f.org } })).toBe(0);
  expect(await prisma.apiKey.count({ where: { projectId: f.project, revokedAt: null } })).toBe(1);
  expect(await refusal(await f.console(owner, '/api/workspace/deletion'))).toEqual({ status: 404, code: 'not_found' });
});

it.each(['retention_lock', 'retention_pause', 'export_approval'])(
  'refuses while any project has an active %s, before anything of any project is deleted',
  async (kind) => {
    const f = await workspace();
    await f.add({ id: `kept-${randomUUID()}` });
    const other = await secondProject(f);
    const before = await stored(f.project, other.id);
    // On the newest project: the older ones would already be gone if the check came project by project.
    expect((await f.console(f.owner, `/api/projects/${other.id}/safeguards`, 'POST', { kind, reason: 'QA case' })).status).toBe(201);

    const response = await f.request(f.owner, f.org);
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatchObject({
      code: 'project_held',
      details: { projects: [{ id: other.id, safeguards: [kind] }] },
    });
    expect(await stored(f.project, other.id)).toBe(before);
    expect(await prisma.apiKey.count({ where: { projectId: other.id, revokedAt: null } })).toBe(1);
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: f.org } })).deletionRequestedAt).toBeNull();
    // Deleting the row directly does not get around a lock or a pause either.
    if (kind !== 'export_approval') await expect(prisma.organization.delete({ where: { id: f.org } })).rejects.toThrow(/logbird_project_safeguard/);
    // Export approval holds the workspace, not the single project.
    const { slug } = await prisma.project.findUniqueOrThrow({ where: { id: other.id } });
    const single = await f.console(f.owner, `/api/projects/${other.id}?confirm=${slug}`, 'DELETE');
    expect(single.status).toBe(kind === 'export_approval' ? 204 : 409);
    expect(await stored(f.project)).toBeGreaterThan(0);
  },
);

it('never lets a safeguard slip in between the check and the deletion', async () => {
  const f = await workspace();
  const place = (db: Pick<typeof prisma, 'projectSafeguard'> = prisma) =>
    db.projectSafeguard.create({
      data: { projectId: f.project, kind: 'retention_pause', reason: 'QA race', createdById: f.owner.id, createdByName: 'QA owner' },
    });
  const request = () => requestWorkspaceDeletion({ organizationId: f.org, userId: f.owner.id, confirm: f.org });
  // The pause's transaction is open when the request arrives: the request waits for it, then sees it.
  let pending: Promise<unknown> | undefined;
  let settled = false;
  await prisma.$transaction(async (tx) => {
    await place(tx as typeof prisma);
    pending = request().finally(() => {
      settled = true;
    });
    pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settled).toBe(false);
  });
  await expect(pending).rejects.toMatchObject({ code: 'project_held' });

  // At the same moment, exactly one of the two wins.
  for (let round = 0; round < 8; round++) {
    await prisma.projectSafeguard.deleteMany({ where: { projectId: f.project } });
    await prisma.workspaceDeletion.deleteMany({ where: { organizationId: f.org } });
    await prisma.organization.update({ where: { id: f.org }, data: { deletionRequestedAt: null } });
    const [pause, deletion] = await Promise.allSettled([place(), request()]);
    expect([pause.status, deletion.status].sort()).toEqual(['fulfilled', 'rejected']);
    if (pause.status === 'rejected') expect(isWorkspaceDeletingError(pause.reason)).toBe(true);
  }
});

it.each(['retention_lock', 'retention_pause', 'export_approval'])('stops before the first project if a %s is there all the same', async (kind) => {
  const f = await workspace();
  await f.add({ id: `kept-${randomUUID()}` });
  const other = await secondProject(f);
  const { id, requestedAt } = await accepted(await f.request(f.owner, f.org));
  const before = await stored(f.project, other.id);
  // Only possible by reopening the workspace behind Logbird's back.
  const reopen = (deletionRequestedAt: Date | null) => prisma.organization.update({ where: { id: f.org }, data: { deletionRequestedAt } });
  await reopen(null);
  const data = { projectId: other.id, kind, reason: 'QA case', createdById: f.owner.id, createdByName: 'QA owner' };
  const safeguard = await prisma.projectSafeguard.create({ data });
  await reopen(new Date(requestedAt));

  expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'failed', lastError: 'project_held', projectsDeleted: 0 });
  expect(await stored(f.project, other.id)).toBe(before);
  expect(await prisma.project.count({ where: { organizationId: f.org, exportDeleteStartedAt: null } })).toBe(2);

  await prisma.projectSafeguard.delete({ where: { id: safeguard.id } });
  await accepted(await f.request(f.owner, f.org));
  expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'completed', projectsDeleted: 2 });
});

it('closes the workspace at once, then deletes every event and row of it and nothing of a neighbor', async () => {
  const f = await workspace(['owner', 'owner']);
  const [owner, coOwner] = f.people as [Person, Person];
  const neighbor = await workspace();
  await neighbor.add({ id: `neighbor-${randomUUID()}` });
  await drainTestAudit(neighbor.org);
  const neighborRows = await stored(neighbor.project, `ws:${neighbor.org}`);
  const neighborOutbox = await prisma.auditOutbox.count({ where: { stream: `ws:${neighbor.org}` } });

  const second = await secondProject(f);
  await f.add({ id: `gone-${randomUUID()}`, tenant: { id: 'biz_5' } });
  const { secret } = await f.readKey();
  const exported = await f.download(await f.call(owner, '/export?format=jsonl'));
  expect(exported.status).toBe(200);
  const manifest = { namespace: 'qa', kid: 'qa', jws: 'qa' };
  await prisma.exportManifest.create({ data: { ...manifest, exportId: exported.exportId, organizationId: f.org, projectId: f.project } });
  await prisma.exportManifest.create({
    data: { ...manifest, exportId: randomUUID(), organizationId: neighbor.org, projectId: neighbor.project },
  });
  const lease = await prisma.exportLease.create({
    data: {
      id: randomUUID(),
      namespace: 'qa',
      userId: owner.id,
      workspaceId: f.org,
      projectId: f.project,
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  await drainTestAudit(f.org);
  expect(await stored(`ws:${f.org}`)).toBeGreaterThan(0);

  const [first, again] = await Promise.all([f.request(owner, f.org), f.request(coOwner, f.org)]);
  const deletion = await accepted(first as Response);
  expect((await accepted(again as Response)).id).toBe(deletion.id);
  expect(deletion).toMatchObject({ status: 'pending', projects: { total: 2, deleted: 0 }, completedAt: null, error: null });

  // Closed to every reader and writer before the first event goes.
  for (const path of [
    `/api/projects/${f.project}`,
    `/api/projects/${f.project}/events`,
    '/api/projects',
    '/api/workspace/activity',
    '/api/workspace/setup',
  ])
    expect(await refusal(await f.console(owner, path)), path).toEqual({ status: 409, code: 'workspace_deleting' });
  expect(await refusal(await f.console(owner, '/api/projects', 'POST', { name: 'QA Late', retentionDays: 90 }))).toMatchObject({ status: 409 });
  expect(await refusal(await f.console(owner, '/api/workspace', 'PATCH', { name: 'QA Late' }))).toMatchObject({ status: 409 });
  expect((await f.v1(secret, '/events')).status).toBe(401);
  expect((await f.v1(second.secret, '/events', 'POST', { events: [{ action: 'late.event' }] })).status).toBe(401);
  expect((await prisma.exportLease.findUniqueOrThrow({ where: { id: lease.id } })).invalidated).toBe(true);
  const invite = await f.console(owner, '/api/auth/organization/invite-member', 'POST', {
    organizationId: f.org,
    email: 'late@example.test',
    role: 'member',
  });
  expect(invite.status).toBe(409);
  expect((await invite.json()).code).toBe('WORKSPACE_DELETING');
  const me = await (await f.console(owner, '/api/me')).json();
  expect(me.organizations[0].deletionRequestedAt).toBe(deletion.requestedAt);
  // The database refuses the same writes from code that never heard of deletion.
  const key = generateApiKey('ingest');
  const soon = new Date(Date.now() + 60_000);
  for (const write of [
    () => prisma.project.create({ data: { organizationId: f.org, name: 'QA', slug: 'qa-late' } }),
    () => prisma.project.update({ where: { id: neighbor.project }, data: { organizationId: f.org } }),
    () => prisma.apiKey.create({ data: { projectId: f.project, name: 'QA', kind: 'ingest', hash: key.hash, prefix: key.prefix } }),
    () => prisma.inviteLink.create({ data: { organizationId: f.org, token: randomUUID(), role: 'member', expiresAt: soon } }),
    () =>
      prisma.invitation.create({
        data: { id: randomUUID(), organizationId: f.org, email: 'late@example.test', inviterId: owner.id, expiresAt: soon },
      }),
    () =>
      prisma.member.create({
        data: { id: randomUUID(), organizationId: f.org, userId: neighbor.owner.id, role: 'member', createdAt: new Date() },
      }),
  ])
    expect(
      isWorkspaceDeletingError(
        await write().then(
          () => undefined,
          (error: unknown) => error,
        ),
      ),
    ).toBe(true);

  // Two runners at once: one owns it.
  const runs = await Promise.all([runWorkspaceDeletion(deletion.id), runWorkspaceDeletion(deletion.id)]);
  expect(runs.filter(Boolean)).toHaveLength(1);
  expect(runs.find(Boolean)).toMatchObject({ status: 'completed', projectsDeleted: 2, lastError: null, leaseUntil: null });
  expect(await runWorkspaceDeletion(deletion.id)).toBeUndefined();

  expect(await stored(f.project, second.id, `ws:${f.org}`)).toBe(0);
  expect(await prisma.organization.findUnique({ where: { id: f.org } })).toBeNull();
  expect(await prisma.project.count({ where: { id: { in: [f.project, second.id] } } })).toBe(0);
  expect(await prisma.ingestReceipt.count({ where: { projectId: { in: [f.project, second.id, `ws:${f.org}`] } } })).toBe(0);
  expect(await prisma.auditOutbox.count({ where: { stream: `ws:${f.org}` } })).toBe(0);
  expect(await prisma.exportLease.count({ where: { workspaceId: f.org } })).toBe(0);
  expect(await prisma.exportManifest.count({ where: { organizationId: f.org } })).toBe(0);
  expect(await prisma.session.count({ where: { activeOrganizationId: f.org } })).toBe(0);
  // People keep their accounts and sessions.
  expect(await (await f.console(owner, '/api/me')).json()).toMatchObject({ organizations: [], activeOrganizationId: null });

  // The receipt outlives the workspace, for whoever asked, and names nobody.
  const requester = (await prisma.workspaceDeletion.findUniqueOrThrow({ where: { id: deletion.id } })).requestedById;
  const [asked, didNot] = requester === owner.id ? [owner, coOwner] : [coOwner, owner];
  const receipt = await f.console(asked, `/api/workspace/deletion?id=${deletion.id}`);
  expect(workspaceDeletionSchema.parse(await receipt.json())).toMatchObject({ status: 'completed', projects: { total: 2, deleted: 2 } });
  expect((await f.console(didNot, `/api/workspace/deletion?id=${deletion.id}`)).status).toBe(404);
  expect((await f.console(asked, '/api/workspace/deletion')).status).toBe(403);

  expect(await stored(neighbor.project, `ws:${neighbor.org}`)).toBe(neighborRows);
  expect(await prisma.auditOutbox.count({ where: { stream: `ws:${neighbor.org}` } })).toBe(neighborOutbox);
  expect(await prisma.exportManifest.count({ where: { organizationId: neighbor.org } })).toBe(1);
  expect((await neighbor.call(neighbor.owner, '')).status).toBe(200);

  // An activity record written by a request that began earlier is dropped, not stored.
  await storeAuditEvent(`ws:${f.org}`, { action: 'auth.signed_in', actor: { type: 'user', id: owner.id } });
  await drainTestAudit(f.org);
  expect(await prisma.auditOutbox.count({ where: { stream: `ws:${f.org}` } })).toBe(0);
  expect(await stored(`ws:${f.org}`)).toBe(0);
});

it('stays closed and unfinished when ClickHouse fails half way, and finishes when retried', async () => {
  const f = await workspace();
  await f.add({ id: `first-${randomUUID()}` });
  const second = await secondProject(f);
  await drainTestAudit(f.org);
  const { id } = await accepted(await f.request(f.owner, f.org));

  failDeletes(second.id);
  expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'pending', lastError: 'delete_unverified', projectsDeleted: 1, completedAt: null });
  // One project is gone. What is left says so and cannot be used as if it were whole.
  expect(await stored(f.project)).toBe(0);
  expect(await stored(second.id)).toBeGreaterThan(0);
  expect((await prisma.project.findMany({ where: { organizationId: f.org } })).map((p) => p.id)).toEqual([second.id]);
  expect(await stored(`ws:${f.org}`)).toBeGreaterThan(0);
  expect(await refusal(await f.console(f.owner, '/api/projects'))).toEqual({ status: 409, code: 'workspace_deleting' });
  expect(await (await f.console(f.owner, '/api/workspace/deletion')).json()).toMatchObject({
    status: 'pending',
    error: 'delete_unverified',
    projects: { total: 2, deleted: 1 },
  });
  // Not due yet, so a runner leaves it alone.
  expect(await runWorkspaceDeletion(id)).toBeUndefined();

  // The projects go, and then the last step fails: the workspace must outlive its own activity.
  vi.restoreAllMocks();
  failDeletes(`ws:${f.org}`);
  await accepted(await f.request(f.owner, f.org));
  expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'pending', lastError: 'delete_unverified', projectsDeleted: 2 });
  expect(await prisma.organization.findUnique({ where: { id: f.org } })).not.toBeNull();
  expect(await stored(`ws:${f.org}`)).toBeGreaterThan(0);

  // Ten attempts without progress: it waits for an owner instead of hammering a broken store.
  await prisma.workspaceDeletion.update({ where: { id }, data: { attempts: 9, nextAttemptAt: new Date(0) } });
  expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'failed', attempts: 10 });
  await makeDue(id);
  expect(await runWorkspaceDeletion(id)).toBeUndefined();

  vi.restoreAllMocks();
  expect(await refusal(await f.request(f.owner, 'wrong'))).toEqual({ status: 422, code: 'confirmation_required' });
  expect(await accepted(await f.request(f.owner, f.org))).toMatchObject({ id, status: 'pending' });
  expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'completed', projectsDeleted: 2 });
  expect(await stored(f.project, second.id, `ws:${f.org}`)).toBe(0);
  expect(await prisma.organization.findUnique({ where: { id: f.org } })).toBeNull();
});

it('waits for a write that may still land, without holding up the other projects', async () => {
  const f = await workspace();
  await f.add({ id: `unsettled-${randomUUID()}` });
  const second = await secondProject(f);
  const claim = { projectId: f.project, eventId: `in-flight-${randomUUID()}` };
  await prisma.ingestReceipt.create({
    data: { ...claim, organizationId: f.org, fingerprint: 'qa', receivedAt: new Date(), eventAt: new Date() },
  });
  const { id } = await accepted(await f.request(f.owner, f.org));
  const waiting = await runWorkspaceDeletion(id);
  expect(waiting).toMatchObject({ status: 'pending', lastError: 'ingest_pending', projectsDeleted: 1 });
  expect((waiting?.nextAttemptAt.getTime() ?? 0) - Date.now()).toBeGreaterThan(30_000);
  expect(await stored(second.id)).toBe(0);
  expect(await stored(f.project)).toBeGreaterThan(0);

  await prisma.ingestReceipt.update({ where: { projectId_eventId: claim }, data: { claimedAt: new Date(Date.now() - 10 * 60_000) } });
  await makeDue(id);
  expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'completed' });
  expect(await stored(f.project)).toBe(0);
});

it('waits for an event that is still being counted, then removes the event and its count', async () => {
  const f = await workspace();
  const { id } = await accepted(await f.request(f.owner, f.org));
  const usage = async () => {
    const where = { organizationId: f.org };
    const [day, month] = await Promise.all([
      prisma.workspaceEventDay.aggregate({ where, _sum: { events: true } }),
      prisma.workspaceEventMonth.aggregate({ where, _sum: { events: true } }),
    ]);
    return { day: Number(day._sum.events ?? 0), month: Number(month._sum.events ?? 0) };
  };
  // Every row the confirmation could count this event in, uncommitted: whichever it picks, it waits for this transaction.
  const rolledBack = new Error('Released by the test');
  let release = () => {};
  let held = (_pid: number) => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holding = new Promise<number>((resolve) => {
    held = resolve;
  });
  const holder = prisma
    .$transaction(
      async (tx) => {
        await tx.$executeRaw`INSERT INTO "WorkspaceEventDay" ("organizationId", "projectId", day, shard, events)
          SELECT ${f.org}, ${f.project}, (now() AT TIME ZONE 'UTC')::date + ahead, shard, 0
          FROM generate_series(0, 1) AS ahead, generate_series(0, 7) AS shard`;
        const [backend] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        held(backend?.pid as number);
        await released;
        throw rolledBack;
      },
      { timeout: 30_000 },
    )
    .catch((error: unknown) => {
      if (error !== rolledBack) throw error;
    });
  let writing: ReturnType<typeof ingest> | undefined;
  try {
    const pid = await Promise.race([holding, holder.then(() => 0)]);
    const blocked = async () => {
      const [waiting] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid)) AND query LIKE '%UPDATE "IngestReceipt"%'`;
      return waiting?.n;
    };
    // A request that passed its checks before the workspace was closed.
    writing = ingest(f.project, { id: `counted-${randomUUID()}`, action: 'booking.updated' });
    writing.catch(() => undefined);
    await vi.waitFor(async () => expect(await blocked()).toBe(1), { timeout: 15_000, interval: 25 });
    const before = await stored(f.project);
    expect(before).toBeGreaterThan(0);

    expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'pending', lastError: 'project_busy', projectsDeleted: 0, completedAt: null });
    // The attempt ended while the write was still waiting, and touched nothing.
    expect(await blocked()).toBe(1);
    expect(await stored(f.project)).toBe(before);
    expect(await prisma.project.findUnique({ where: { id: f.project } })).toMatchObject({ exportDeleteStartedAt: null });
    expect(await prisma.organization.count({ where: { id: f.org } })).toBe(1);
    expect(await prisma.ingestReceipt.count({ where: { projectId: f.project, confirmedAt: null } })).toBe(1);
  } finally {
    release();
    await holder;
    await writing?.catch(() => undefined);
  }
  expect(await writing).toMatchObject({ accepted: 1 });
  expect(await usage()).toEqual({ day: 1, month: 1 });

  await makeDue(id);
  expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'completed', projectsDeleted: 1, lastError: null });
  expect(await prisma.organization.count({ where: { id: f.org } })).toBe(0);
  expect(await prisma.ingestReceipt.count({ where: { projectId: f.project } })).toBe(0);
  expect(await usage()).toEqual({ day: 0, month: 0 });
  expect(await stored(f.project, `ws:${f.org}`)).toBe(0);
});

it('takes over from a crashed runner, and leaves a live one alone', async () => {
  const org = randomUUID();
  bare.push(org);
  const f = await workspace();
  await prisma.organization.create({ data: { id: org, name: 'QA Empty', slug: org, createdAt: new Date() } });
  await prisma.member.create({ data: { id: randomUUID(), organizationId: org, userId: f.owner.id, role: 'owner', createdAt: new Date() } });
  const { id } = await requestWorkspaceDeletion({ organizationId: org, userId: f.owner.id, confirm: org });
  const crash = (leaseUntil: Date) => prisma.workspaceDeletion.update({ where: { id }, data: { status: 'running', attempts: 1, leaseUntil } });
  await crash(new Date(Date.now() + 60_000));
  expect(await runWorkspaceDeletion(id)).toBeUndefined();
  // Asking again must not start a second runner next to the live one.
  expect(await requestWorkspaceDeletion({ organizationId: org, userId: f.owner.id, confirm: org })).toMatchObject({ id, status: 'running' });
  expect(await runWorkspaceDeletion(id)).toBeUndefined();
  await crash(new Date(Date.now() - 1000));
  expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'completed', projectsTotal: 0 });
  // The owner's other workspace is untouched.
  expect(await prisma.organization.findUnique({ where: { id: f.org } })).not.toBeNull();
});
