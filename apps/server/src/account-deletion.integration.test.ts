import { randomUUID } from 'node:crypto';
import { prisma } from '@logbird/database';
import { afterEach, expect, it, vi } from 'vitest';
import { app } from './app';
import { type EvidenceFixture, evidenceFixture, type Person } from './evidence-fixture';
import { drainTestAudit } from './test-audit';
import { runWorkspaceDeletion } from './workspace-deletion';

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
