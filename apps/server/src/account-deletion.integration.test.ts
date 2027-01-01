import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { CLICKHOUSE_PLAIN_READ } from '@logbird/clickhouse';
import { prisma, storeAuditEvent, withProjectLock } from '@logbird/database';
import { afterEach, expect, it, vi } from 'vitest';
import { app } from './app';
import { maintenanceClickhouse as ch } from './clickhouse';
import { captureDeletions } from './deletion-inventory';
import { reconcileDeletions } from './deletion-recovery';
import { type EvidenceFixture, evidenceFixture, type Person } from './evidence-fixture';
import { assertScratchServices } from './orphans';
import { projectScopedTables, quoteIdentifier } from './project-emptiness';
import { drainTestAudit } from './test-audit';
import { requestWorkspaceDeletion, runWorkspaceDeletion } from './workspace-deletion';

const mail = vi.hoisted(() => {
  process.env.AUTH_RATE_LIMIT_PER_MINUTE = '10000';
  return { down: false };
});
// Real SMTP to the local Mailpit, except while a test takes it down.
vi.mock('@logbird/email/send', async (original) => {
  const actual = await original<typeof import('@logbird/email/send')>();
  const unlessDown =
    <A extends unknown[], R>(send: (...args: A) => Promise<R>) =>
    (...args: A) =>
      mail.down ? Promise.reject(new Error('fictional SMTP outage')) : send(...args);
  return { ...actual, sendSignInCode: unlessDown(actual.sendSignInCode), sendAccountDeleted: unlessDown(actual.sendAccountDeleted) };
});

const MAILPIT = process.env.MAILPIT_URL ?? 'http://127.0.0.1:8025';
const fixtures: EvidenceFixture[] = [];
const deletedIds: string[] = [];
const newUsers: string[] = [];
afterEach(async () => {
  mail.down = false;
  const organizations = fixtures.map((f) => f.org);
  // Newest first: a person can still own the workspaces created after their own.
  for (const f of fixtures.splice(0).reverse()) await f.cleanup();
  await prisma.user.deleteMany({ where: { id: { in: newUsers.splice(0) } } });
  await prisma.accountDeletion.deleteMany({ where: { userId: { in: deletedIds.splice(0) } } });
  await prisma.workspaceDeletion.deleteMany({ where: { organizationId: { in: organizations } } });
});

async function workspace(roles: Parameters<typeof evidenceFixture>[0]) {
  const f = await evidenceFixture(roles);
  fixtures.push(f);
  return f;
}
const join = (f: EvidenceFixture, person: Person, role: string) =>
  prisma.member.create({ data: { id: randomUUID(), organizationId: f.org, userId: person.id, role, createdAt: new Date() } });
const call = (person: Person, path: string, method = 'GET', body?: unknown) =>
  app.request(`/api/account/deletion${path}`, {
    method,
    headers: { cookie: person.cookie, 'Content-Type': 'application/json', Origin: process.env.APP_URL ?? 'http://localhost:4600' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const emailOf = async (person: Person) => (await prisma.user.findUniqueOrThrow({ where: { id: person.id } })).email;
async function newest(address: string, subject: RegExp) {
  const { messages } = await (await fetch(`${MAILPIT}/api/v1/search?${new URLSearchParams({ query: `to:${address}` })}`)).json();
  const found = messages.find((m: { Subject: string }) => subject.test(m.Subject));
  return found ? ((await (await fetch(`${MAILPIT}/api/v1/message/${found.ID}`)).json()) as { Subject: string; Text: string }) : undefined;
}
async function codeFor(person: Person) {
  const email = await emailOf(person);
  expect((await call(person, '/code', 'POST')).status).toBe(200);
  const message = await newest(email, /account deletion code/);
  return { email, code: message?.Text.match(/\b\d{6}\b/)?.[0] ?? '' };
}
const confirm = (person: Person, body: { email: string; code: string }) => {
  deletedIds.push(person.id);
  return call(person, '', 'POST', { confirm: body.email, code: body.code });
};
const refusal = async (response: Response) => ({ status: response.status, code: (await response.json()).error?.code as string });
const owners = (org: string) => prisma.member.count({ where: { organizationId: org, role: 'owner' } });

it.runIf(process.env.LOGBIRD_DELETION_DRILL === '1')('replays verified unfinished deletion after the requester deletes their account', async () => {
  assertScratchServices();
  expect(await captureDeletions()).toEqual({ workspaces: [], accounts: [] });
  const f = await workspace(['owner', 'owner', 'member']);
  const [owner, coOwner, member] = f.people as [Person, Person, Person];
  const request = { organizationId: f.org, userId: owner.id, confirm: f.org };
  const outsider = { ...request, userId: member.id };
  await expect(
    requestWorkspaceDeletion(outsider, { id: randomUUID(), organizationId: f.org, requestedById: member.id, requestedAt: new Date() }),
  ).rejects.toMatchObject({ code: 'forbidden' });
  const accepted = await requestWorkspaceDeletion(request);
  expect((await confirm(owner, await codeFor(owner))).status).toBe(200);
  expect(await prisma.member.count({ where: { userId: owner.id } })).toBe(0);
  await expect(requestWorkspaceDeletion(request)).rejects.toMatchObject({ code: 'forbidden' });
  for (const change of [{ id: randomUUID() }, { requestedAt: new Date(+accepted.requestedAt + 1) }])
    await expect(requestWorkspaceDeletion(request, { ...accepted, ...change })).rejects.toThrow(/conflicts/);
  await expect(requestWorkspaceDeletion({ ...request, userId: coOwner.id }, { ...accepted, requestedById: coOwner.id })).rejects.toThrow(/conflicts/);
  // A receipt alone must not authorize a purge of a workspace restored without its closing fence.
  await prisma.organization.update({ where: { id: f.org }, data: { deletionRequestedAt: null } });
  await expect(requestWorkspaceDeletion(request, accepted)).rejects.toThrow(/conflicts/);
  await prisma.organization.update({ where: { id: f.org }, data: { deletionRequestedAt: accepted.requestedAt } });
  const raw = JSON.stringify(await captureDeletions());
  const plan = await reconcileDeletions(raw);
  expect(plan).toMatchObject({ workspaceIds: [f.org], userIds: [] });
  await reconcileDeletions(raw, plan.digest);
  expect(await prisma.workspaceDeletion.findUnique({ where: { id: accepted.id } })).toMatchObject({ status: 'completed', requestedById: owner.id });
  expect(await prisma.organization.count({ where: { id: f.org } })).toBe(0);
  expect(await prisma.user.count({ where: { id: coOwner.id } })).toBe(1);
});

it.runIf(process.env.LOGBIRD_DELETION_DRILL === '1')(
  'replays verified removals after restoring both stores, including a blocked purge and retry',
  async () => {
    assertScratchServices();
    expect(await captureDeletions()).toEqual({ workspaces: [], accounts: [] });
    const f = await workspace(['owner']);
    const owner = f.people[0] as Person;
    const neighbor = await workspace(['owner']);
    await join(neighbor, owner, 'member');
    const key = await f.readKey();
    const kept = await neighbor.readKey();
    const event = { id: randomUUID(), occurredAt: new Date(Date.now() - 7_200_000).toISOString(), attributes: { example: 'late' } };
    for (const fixture of [f, neighbor]) {
      expect(await fixture.add(event)).toMatchObject({ accepted: 1 });
      await storeAuditEvent(`ws:${fixture.org}`, { action: 'auth.signed_in', actor: { type: 'user', id: owner.id } });
      await drainTestAudit(fixture.org);
    }
    const tables = await projectScopedTables(ch);
    async function counts(ids: string[]) {
      const result: Record<string, number> = {};
      for (const table of tables) {
        const rows = await ch.query({
          query: `SELECT count() FROM ${quoteIdentifier(table)} WHERE project_id IN {ids:Array(String)}`,
          query_params: { ids },
          format: 'TabSeparatedRaw',
          clickhouse_settings: CLICKHOUSE_PLAIN_READ,
        });
        result[table] = Number(await rows.text());
      }
      return result;
    }
    const streams = [f.project, `ws:${f.org}`];
    const before = await counts(streams);
    expect(before).toMatchObject({ events: 2, event_ids: 2, events_by_minute: 2, events_lateness_by_hour: 1, attribute_keys: 1 });
    expect(before.entities).toBeGreaterThan(0);
    const neighborBefore = await counts([neighbor.project]);

    // A logical snapshot of just the fictional rows that will be removed. Rebuild derived rows through the real views.
    const userId = owner.id;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const sessions = await prisma.session.findMany({ where: { userId } });
    const members = await prisma.member.findMany({ where: { userId } });
    const org = await prisma.organization.findUniqueOrThrow({ where: { id: f.org } });
    const project = await prisma.project.findUniqueOrThrow({ where: { id: f.project } });
    const apiKey = await prisma.apiKey.findUniqueOrThrow({ where: { id: key.id } });
    const receipts = await prisma.ingestReceipt.findMany({ where: { organizationId: f.org } });
    const snapshot = await buffer(
      (
        await ch.exec({
          query: 'SELECT * FROM events WHERE project_id IN {streams:Array(String)} FORMAT Native',
          query_params: { streams },
        })
      ).stream,
    );

    const requested = await f.console(owner, '/api/workspace/deletion', 'POST', { confirm: f.org });
    expect(requested.status).toBe(202);
    const { id } = await requested.json();
    expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'completed' });
    expect((await confirm(owner, await codeFor(owner))).status).toBe(200);
    await drainTestAudit(neighbor.org);
    const inventory = await captureDeletions();
    expect(inventory.workspaces.map((row) => row.organizationId)).toEqual([f.org]);
    expect(inventory.accounts.map((row) => row.userId)).toEqual([userId]);
    const raw = JSON.stringify(inventory);
    const empty = Object.fromEntries(tables.map((table) => [table, 0]));
    expect(await counts(streams)).toEqual(empty);

    await prisma.$transaction([
      prisma.workspaceDeletion.delete({ where: { id } }),
      prisma.accountDeletion.delete({ where: { userId } }),
      prisma.user.create({ data: user }),
      prisma.organization.create({ data: org }),
      prisma.member.createMany({ data: members }),
      prisma.session.createMany({ data: sessions }),
      prisma.project.create({ data: project }),
      prisma.apiKey.create({ data: { ...apiKey, scope: undefined } }),
      prisma.ingestReceipt.createMany({ data: receipts }),
    ]);
    await buffer((await ch.exec({ query: 'INSERT INTO events FORMAT Native', values: Readable.from([snapshot]) })).stream);
    expect(await counts(streams)).toEqual(before);
    const plan = await reconcileDeletions(raw);
    expect(plan).toMatchObject({ applied: false, workspaceIds: [f.org], userIds: [userId] });
    await expect(reconcileDeletions(raw, 'wrong')).rejects.toThrow(/changed/);
    const accountOnly = JSON.stringify({ workspaces: [], accounts: inventory.accounts });
    await expect(reconcileDeletions(accountOnly, (await reconcileDeletions(accountOnly)).digest)).rejects.toMatchObject({
      code: 'last_workspace_owner',
    });
    const hold = await prisma.projectSafeguard.create({
      data: { projectId: f.project, kind: 'retention_pause', reason: 'QA restore hold', createdById: userId, createdByName: 'QA owner' },
    });
    await expect(reconcileDeletions(raw, plan.digest)).rejects.toMatchObject({ code: 'project_held' });
    await prisma.projectSafeguard.delete({ where: { id: hold.id } });
    expect((await f.v1(key.secret, '/events')).status).toBe(200);
    expect((await f.console(owner, '/api/me')).status).toBe(200);

    await withProjectLock(f.project, async () => {
      await expect(reconcileDeletions(raw, plan.digest)).rejects.toThrow(/project_busy/);
    });
    expect(await prisma.workspaceDeletion.findUnique({ where: { id } })).toMatchObject({ status: 'pending', projectsDeleted: 0 });
    expect((await f.v1(key.secret, '/events')).status).toBe(401);
    expect((await f.console(owner, '/api/projects')).status).toBe(409);
    expect(await counts(streams)).toEqual(before);
    await expect(reconcileDeletions('{"workspaces":[],"accounts":[]}')).rejects.toThrow(/disagree/);
    await reconcileDeletions(raw, plan.digest);
    expect(await counts(streams)).toEqual(empty);
    expect(await prisma.ingestReceipt.count({ where: { organizationId: f.org } })).toBe(0);
    expect(await prisma.session.count({ where: { userId } })).toBe(0);
    expect(await prisma.apiKey.count({ where: { id: key.id } })).toBe(0);
    expect((await f.console(owner, '/api/me')).status).toBe(401);
    expect(await prisma.member.count({ where: { userId } })).toBe(0);
    expect(await captureDeletions()).toEqual(inventory);
    await expect(reconcileDeletions(raw, plan.digest)).rejects.toThrow(/changed/);
    const done = await reconcileDeletions(raw);
    expect(await reconcileDeletions(raw, done.digest)).toMatchObject({ applied: true, workspaceIds: [], userIds: [] });
    expect(await counts([neighbor.project])).toEqual(neighborBefore);
    expect(await owners(neighbor.org)).toBe(1);
    const retained = await neighbor.v1(kept.secret, `/events/${event.id}`);
    expect(retained.status).toBe(200);
    expect(await retained.json()).toMatchObject({ event: { id: event.id, action: 'booking.created' } });
  },
);

it('deletes the account, its sessions and memberships, and keeps what the workspaces recorded and still use', async () => {
  const f = await workspace(['owner', 'owner']);
  const [stays, leaves] = f.people as [Person, Person];
  const second = await workspace(['owner']);
  await join(second, leaves, 'member');
  const email = await emailOf(leaves);
  // A second device, a key and a view others rely on, a pending invitation, and an event that names the person.
  await prisma.session.create({
    data: { id: randomUUID(), token: randomUUID(), userId: leaves.id, expiresAt: new Date(Date.now() + 3_600_000), activeOrganizationId: f.org },
  });
  const key = await f.readKey();
  await prisma.apiKey.update({ where: { id: key.id }, data: { createdById: leaves.id } });
  const view = await prisma.savedView.create({ data: { projectId: f.project, name: 'QA view', state: {}, createdById: leaves.id } });
  await prisma.invitation.create({
    data: { id: randomUUID(), organizationId: f.org, email: 'invited@example.test', inviterId: leaves.id, expiresAt: new Date(Date.now() + 60_000) },
  });
  const eventId = `named-${randomUUID()}`;
  await f.add({ id: eventId, actor: { id: leaves.id, name: 'Lina Haddad' } });
  expect(await (await call(leaves, '')).json()).toEqual({ email, memberships: 2, blockers: [] });

  const response = await confirm(leaves, await codeFor(leaves));
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie().join(' ')).toMatch(/session_token=;.*Max-Age=0/i);
  expect(await prisma.user.findUnique({ where: { id: leaves.id } })).toBeNull();
  for (const count of [
    prisma.session.count({ where: { userId: leaves.id } }),
    prisma.member.count({ where: { userId: leaves.id } }),
    prisma.verification.count({ where: { OR: [{ identifier: { contains: email } }, { identifier: { contains: leaves.id } }] } }),
  ])
    expect(await count).toBe(0);
  expect((await f.console(leaves, '/api/me')).status).toBe(401);
  // Only the id is kept, to delete the account again after restoring a backup.
  expect(Object.keys(await prisma.accountDeletion.findUniqueOrThrow({ where: { userId: leaves.id } })).sort()).toEqual(['deletedAt', 'userId']);
  expect((await newest(email, /account was deleted/))?.Text).toContain(email);

  // Attribution and shared things stay.
  await drainTestAudit(f.org);
  const event = await (await f.call(stays, `/events/${eventId}`)).json();
  expect(JSON.stringify(event)).toContain('Lina Haddad');
  expect(await prisma.apiKey.findUniqueOrThrow({ where: { id: key.id } })).toMatchObject({ createdById: null, revokedAt: null });
  expect((await f.v1(key.secret, '/events')).status).toBe(200);
  expect(await prisma.savedView.findUniqueOrThrow({ where: { id: view.id } })).toMatchObject({ createdById: null });
  expect(await f.audited()).toEqual(expect.arrayContaining(['member.account_deleted', 'member.invitation.canceled']));
  expect(await second.audited()).toContain('member.account_deleted');
  const activity = await (await f.console(stays, '/api/workspace/activity?q=action:member.account_deleted')).json();
  expect(activity.data[0]).toMatchObject({ actor: { id: leaves.id, name: email } });
  // The people who stay are untouched.
  expect((await f.call(stays, '')).status).toBe(200);
  expect(await prisma.member.count({ where: { organizationId: { in: [f.org, second.org] } } })).toBe(2);

  // The address is free again and starts from nothing.
  await f.console(stays, '/api/auth/email-otp/send-verification-otp', 'POST', { email, type: 'sign-in' });
  const otp = (await newest(email, /sign-in code/))?.Text.match(/\b\d{6}\b/)?.[0];
  const signIn = await app.request('/api/auth/sign-in/email-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: process.env.APP_URL ?? 'http://localhost:4600' },
    body: JSON.stringify({ email, otp }),
  });
  const { user } = await signIn.json();
  newUsers.push(user.id);
  expect(user.id).not.toBe(leaves.id);
  expect(await prisma.member.count({ where: { userId: user.id } })).toBe(0);
});

it('needs the typed address and the emailed code, from the console itself', async () => {
  const f = await workspace(['owner', 'member', 'member']);
  const [, person, other] = f.people as [Person, Person, Person];
  const { email, code } = await codeFor(person);
  expect(await refusal(await call(person, '/code', 'POST'))).toEqual({ status: 429, code: 'code_recently_sent' });
  for (const body of [{ code }, { confirm: 'someone@example.test', code }])
    expect(await refusal(await call(person, '', 'POST', body))).toEqual({ status: 422, code: 'confirmation_required' });
  expect(await refusal(await call(person, '', 'POST', { confirm: email }))).toEqual({ status: 422, code: 'invalid_code' });
  // Someone else's code is no code.
  expect(await refusal(await call(other, '', 'POST', { confirm: await emailOf(other), code }))).toEqual({ status: 422, code: 'invalid_code' });
  const forged = await app.request('/api/account/deletion', {
    method: 'POST',
    headers: { cookie: person.cookie, 'Content-Type': 'application/json', Origin: 'https://attacker.example.test' },
    body: JSON.stringify({ confirm: email, code }),
  });
  expect(forged.status).toBe(403);
  // better-auth's own deletion stays off.
  expect((await f.console(person, '/api/auth/delete-user', 'POST', {})).status).toBe(404);
  // Five wrong guesses spend the code, even at the same time.
  const wrong = code === '000000' ? '000001' : '000000';
  await Promise.all(Array.from({ length: 5 }, () => call(person, '', 'POST', { confirm: email, code: wrong })));
  expect(await refusal(await call(person, '', 'POST', { confirm: email, code }))).toEqual({ status: 422, code: 'invalid_code' });
  expect(await prisma.user.count({ where: { id: { in: [person.id, other.id] } } })).toBe(2);
  expect(await prisma.session.count({ where: { userId: person.id } })).toBe(1);
});

it('refuses the last owner of a workspace and changes nothing until that is settled', async () => {
  const f = await workspace(['owner', 'member']);
  const [owner, member] = f.people as [Person, Person];
  const second = await workspace(['owner']);
  await join(second, owner, 'member');
  const blocker = { id: f.org, name: 'QA Evidence', slug: f.org, deletionRequestedAt: null };
  expect(await (await call(owner, '')).json()).toMatchObject({ memberships: 2, blockers: [blocker] });
  const code = await codeFor(owner);
  const refused = await confirm(owner, code);
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toMatchObject({ code: 'last_workspace_owner', details: { workspaces: [blocker] } });
  expect(await prisma.member.count({ where: { userId: owner.id } })).toBe(2);
  expect(await prisma.session.count({ where: { userId: owner.id } })).toBe(1);
  expect(await second.audited()).not.toContain('member.account_deleted');

  // The same code works once someone else owns the workspace.
  await prisma.member.updateMany({ where: { organizationId: f.org, userId: member.id }, data: { role: 'admin,owner' } });
  expect((await confirm(owner, code)).status).toBe(200);
  expect(await prisma.organization.findUnique({ where: { id: f.org } })).not.toBeNull();
});

it('waits for a workspace deletion to complete before letting its only owner go', async () => {
  const f = await workspace(['owner']);
  const [owner] = f.people as [Person];
  const requested = await f.console(owner, '/api/workspace/deletion', 'POST', { confirm: f.org });
  const { id, requestedAt } = await requested.json();
  expect((await (await call(owner, '')).json()).blockers).toMatchObject([{ id: f.org, deletionRequestedAt: requestedAt }]);
  const code = await codeFor(owner);
  expect(await refusal(await confirm(owner, code))).toEqual({ status: 409, code: 'last_workspace_owner' });
  expect(await runWorkspaceDeletion(id)).toMatchObject({ status: 'completed' });
  expect((await confirm(owner, code)).status).toBe(200);
});

it('leaves every shared workspace an owner when its two owners delete their accounts at once', async () => {
  const home = await workspace(['owner', 'member', 'member']);
  const [, first, second] = home.people as [Person, Person, Person];
  const [a, b] = [await workspace([]), await workspace([])];
  // Joined in opposite orders: removing owners in row order would deadlock.
  for (const f of [a, b]) await join(f, first, 'owner');
  for (const f of [b, a]) await join(f, second, 'owner');
  const codes = [await codeFor(first), await codeFor(second)] as const;
  const outcomes = await Promise.all([confirm(first, codes[0]), confirm(second, codes[1])]);
  const [deleted, refused] = outcomes.sort((x, y) => x.status - y.status) as [Response, Response];
  expect([deleted.status, refused.status]).toEqual([200, 409]);
  // The clear refusal that names the workspaces, not the trigger's or a deadlock.
  expect((await refused.json()).error).toMatchObject({
    code: 'last_workspace_owner',
    details: { workspaces: expect.arrayContaining([expect.objectContaining({ id: a.org }), expect.objectContaining({ id: b.org })]) },
  });
  for (const f of [a, b]) expect(await owners(f.org)).toBe(1);
  expect(await prisma.user.count({ where: { id: { in: [first.id, second.id] } } })).toBe(1);
});

it('does not pretend a code was sent, or undo a deletion, when email is down', async () => {
  const f = await workspace(['owner', 'member']);
  const person = f.people[1] as Person;
  mail.down = true;
  expect(await refusal(await call(person, '/code', 'POST'))).toEqual({ status: 503, code: 'email_unavailable' });
  mail.down = false;
  // No minute to wait: nothing was sent.
  const code = await codeFor(person);
  mail.down = true;
  expect((await confirm(person, code)).status).toBe(200);
  expect(await prisma.user.findUnique({ where: { id: person.id } })).toBeNull();
});
