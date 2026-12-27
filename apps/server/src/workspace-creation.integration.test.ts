import { randomUUID } from 'node:crypto';
import { auth } from '@logbird/auth';
import { type Prisma, prisma } from '@logbird/database';
import { afterEach, expect, it, vi } from 'vitest';
import { app } from './app';
import { type EvidenceFixture, evidenceFixture, type Person } from './evidence-fixture';

vi.hoisted(() => {
  process.env.AUTH_RATE_LIMIT_PER_MINUTE = '10000';
});

// Creating a workspace while its creator deletes their account, through the real endpoints. The order is forced with
// Postgres locks held by the test, never with sleeps: each step waits until the other request is seen waiting.
const MAILPIT = process.env.MAILPIT_URL ?? 'http://127.0.0.1:8025';
const fixtures: EvidenceFixture[] = [];
const slugs: string[] = [];
const people: string[] = [];
const releases: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) await release();
  vi.restoreAllMocks();
  await prisma.organization.deleteMany({ where: { slug: { in: slugs.splice(0) } } });
  for (const f of fixtures.splice(0).reverse()) await f.cleanup();
  await prisma.accountDeletion.deleteMany({ where: { userId: { in: people.splice(0) } } });
});

/** Someone who may delete their account: they share their only workspace with another owner. */
async function creator() {
  const f = await evidenceFixture(['owner', 'owner']);
  fixtures.push(f);
  const [person, coOwner] = f.people as [Person, Person];
  people.push(person.id);
  return { f, person, coOwner };
}
const newSlug = () => {
  const slug = `qa-creation-${randomUUID()}`;
  slugs.push(slug);
  return slug;
};
const post = (person: Person, path: string, body: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { cookie: person.cookie, 'Content-Type': 'application/json', Origin: process.env.APP_URL ?? 'http://localhost:4600' },
    body: JSON.stringify(body),
  });
async function deletionOf(person: Person) {
  const { email } = await prisma.user.findUniqueOrThrow({ where: { id: person.id } });
  expect((await post(person, '/api/account/deletion/code', {})).status).toBe(200);
  const { messages } = await (await fetch(`${MAILPIT}/api/v1/search?${new URLSearchParams({ query: `to:${email}` })}`)).json();
  const sent = messages.find((m: { Subject: string }) => /account deletion code/.test(m.Subject));
  const { Text } = await (await fetch(`${MAILPIT}/api/v1/message/${sent.ID}`)).json();
  const code = Text.match(/\b\d{6}\b/)[0];
  return () => post(person, '/api/account/deletion', { confirm: email, code });
}

/** Every way better-auth creates a workspace: its route, and the server API with a session or for a user id. */
const called = (call: Promise<{ id: string } | null>) =>
  call.then(
    (created) => ({ status: 200, id: created?.id }),
    (error: { statusCode?: number }) => ({ status: error.statusCode ?? 500, id: undefined }),
  );
const creationPaths = {
  'the HTTP route': async (person: Person, slug: string) => {
    const response = await post(person, '/api/auth/organization/create', { name: 'QA Creation', slug });
    return { status: response.status, id: (await response.json().catch(() => null))?.id as string | undefined };
  },
  'auth.api with a session': (person: Person, slug: string) =>
    called(auth.api.createOrganization({ headers: new Headers({ cookie: person.cookie }), body: { name: 'QA Creation', slug } })),
  'auth.api for a user id': (person: Person, slug: string) =>
    called(auth.api.createOrganization({ body: { name: 'QA Creation', slug, userId: person.id } })),
};
type CreationPath = keyof typeof creationPaths;
const everyPath = Object.keys(creationPaths) as CreationPath[];

/** Holds a lock in a transaction of its own until released. */
async function hold(lock: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  let open = () => {};
  let ready = (_pid: number) => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const held = new Promise<number>((resolve) => {
    ready = resolve;
  });
  const done = prisma.$transaction(
    async (tx) => {
      const [backend] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await lock(tx);
      ready(backend?.pid as number);
      await gate;
    },
    { timeout: 60_000 },
  );
  const pid = await Promise.race([held, done.then(() => 0)]);
  const release = async () => {
    open();
    await done;
  };
  releases.push(release);
  return { pid, release };
}
const holdOwners = (organizationId: string) =>
  hold((tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`logbird.organization-owners:${organizationId}`}, 0))`);
/** Waits until a connection is blocked by this one, and returns it. */
async function blockedBy(pid: number) {
  for (let i = 0; i < 400; i++) {
    const [waiting] = await prisma.$queryRaw<{ pid: number }[]>`SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid)) LIMIT 1`;
    if (waiting) return waiting.pid;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Nothing waits for connection ${pid}`);
}
const ownersOf = async (organizationId: string) =>
  (await prisma.member.findMany({ where: { organizationId, role: 'owner' }, select: { userId: true } })).map((m) => m.userId);
const recordedCreations = (person: Person) =>
  prisma.auditOutbox.count({
    where: { AND: [{ payload: { path: ['actor', 'id'], equals: person.id } }, { payload: { path: ['action'], equals: 'organization.created' } }] },
  });

it.each(everyPath)('leaves no workspace behind when the account goes first (%s)', async (path) => {
  const { f, person, coOwner } = await creator();
  const slug = newSlug();
  const confirm = await deletionOf(person);
  // The deletion holds the person's row and waits for the test; the creation then waits for the deletion.
  const gate = await holdOwners(f.org);
  const deleting = confirm();
  const deletionPid = await blockedBy(gate.pid);
  const creating = creationPaths[path](person, slug);
  await blockedBy(deletionPid);
  await gate.release();

  expect((await deleting).status).toBe(200);
  const created = await creating;
  expect(await prisma.organization.findMany({ where: { slug }, include: { members: true } })).toEqual([]);
  expect(created).toEqual({ status: 401, id: undefined });
  expect(await prisma.member.count({ where: { userId: person.id } })).toBe(0);
  expect(await prisma.user.count({ where: { id: person.id } })).toBe(0);
  expect(await recordedCreations(person)).toBe(0);
  // The workspace they shared is whole, and its other owner can use the name that was never taken.
  expect(await ownersOf(f.org)).toEqual([coOwner.id]);
  expect((await f.call(coOwner, '')).status).toBe(200);
  expect((await creationPaths[path](coOwner, slug)).status).toBe(200);
});

it.each(['the HTTP route', 'auth.api with a session'] as const)('refuses to delete the account when the creation goes first (%s)', async (path) => {
  const { f, person } = await creator();
  const slug = newSlug();
  const confirm = await deletionOf(person);
  // Making the new workspace the active one is the last write: hold it there, with the membership already written.
  const gate = await hold((tx) => tx.$queryRaw`SELECT id FROM session WHERE "userId" = ${person.id} FOR UPDATE`);
  const creating = creationPaths[path](person, slug);
  const creationPid = await blockedBy(gate.pid);
  // Nobody sees half a workspace meanwhile.
  expect(await prisma.organization.count({ where: { slug } })).toBe(0);
  const deleting = confirm();
  await blockedBy(creationPid);
  await gate.release();

  const created = await creating;
  expect(created.status).toBe(200);
  const refused = await deleting;
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toMatchObject({ code: 'last_workspace_owner', details: { workspaces: [{ id: created.id, slug }] } });
  expect(await ownersOf(created.id as string)).toEqual([person.id]);
  expect(await ownersOf(f.org)).toHaveLength(2);
  expect((await prisma.session.findFirstOrThrow({ where: { userId: person.id } })).activeOrganizationId).toBe(created.id);
  expect(await recordedCreations(person)).toBe(1);
});

it.each(everyPath)('leaves nothing when the connection dies between the two writes, and the retry works (%s)', async (path) => {
  const { person } = await creator();
  const slug = newSlug();
  const gate = await hold((tx) => tx.$queryRaw`SELECT id FROM "user" WHERE id = ${person.id} FOR UPDATE`);
  const creating = creationPaths[path](person, slug);
  const creationPid = await blockedBy(gate.pid);
  await prisma.$queryRaw`SELECT pg_terminate_backend(${creationPid}::int)`;
  expect((await creating).status).toBe(500);
  await gate.release();
  expect(await prisma.organization.count({ where: { slug } })).toBe(0);
  expect(await recordedCreations(person)).toBe(0);

  const retried = await creationPaths[path](person, slug);
  expect(retried.status).toBe(200);
  expect(await ownersOf(retried.id as string)).toEqual([person.id]);
  expect(await recordedCreations(person)).toBe(1);
  // A second use of the same name is still refused, and changes nothing.
  expect((await creationPaths[path](person, slug)).status).toBe(400);
  expect(await prisma.organization.count({ where: { slug } })).toBe(1);
});

it('never leaves an ownerless workspace when many creations race the deletion, unforced', async () => {
  const { person } = await creator();
  const confirm = await deletionOf(person);
  // More at once than there are database connections: a creation must not need a second one.
  const wanted = Array.from({ length: 30 }, newSlug);
  const creating = wanted.map((slug) => creationPaths['the HTTP route'](person, slug));
  const [deletion, ...created] = await Promise.all([confirm(), ...creating]);
  const made = await prisma.organization.findMany({ where: { slug: { in: wanted } }, include: { members: true } });
  expect(created.filter((c) => c.status !== 200 && c.status !== 401)).toEqual([]);
  expect(made.map((w) => w.id).sort()).toEqual(created.flatMap((c) => c.id ?? []).sort());
  for (const workspace of made) expect(workspace.members).toMatchObject([{ userId: person.id, role: 'owner' }]);
  expect(deletion.status).toBe(made.length ? 409 : 200);
});

it('keeps an owner when one deletes their account while the other leaves', async () => {
  const { f, person, coOwner } = await creator();
  const confirm = await deletionOf(person);
  const gate = await holdOwners(f.org);
  const deleting = confirm();
  await blockedBy(gate.pid);
  const leaving = post(coOwner, '/api/auth/organization/leave', { organizationId: f.org });
  await vi.waitFor(async () => {
    const [waiting] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND ${gate.pid}::int = ANY(pg_blocking_pids(pid))`;
    expect(waiting?.n).toBe(2);
  }, 10_000);
  await gate.release();
  // Whoever asked first goes; the other is told why not.
  expect([(await deleting).status, (await leaving).status]).toEqual([200, 409]);
  expect(await ownersOf(f.org)).toEqual([coOwner.id]);
});

it('accepts no invitation for an account that is being deleted, and keeps the invitation', async () => {
  const { f, person } = await creator();
  const other = await evidenceFixture(['owner']);
  fixtures.push(other);
  const { email } = await prisma.user.findUniqueOrThrow({ where: { id: person.id } });
  const invitation = await prisma.invitation.create({
    data: {
      id: randomUUID(),
      organizationId: other.org,
      email,
      role: 'owner',
      inviterId: (other.people[0] as Person).id,
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const confirm = await deletionOf(person);
  const gate = await holdOwners(f.org);
  const deleting = confirm();
  const deletionPid = await blockedBy(gate.pid);
  const accepting = post(person, '/api/auth/organization/accept-invitation', { invitationId: invitation.id });
  await blockedBy(deletionPid);
  await gate.release();
  expect((await deleting).status).toBe(200);
  expect((await accepting).status).toBe(401);
  expect(await ownersOf(other.org)).toEqual([(other.people[0] as Person).id]);
  expect((await prisma.invitation.findUniqueOrThrow({ where: { id: invitation.id } })).status).toBe('pending');
});

it('still counts a workspace written in two steps, as servers up to v0.6 do', async () => {
  const { person } = await creator();
  const slug = newSlug();
  const id = randomUUID();
  await prisma.organization.create({ data: { id, name: 'QA Creation', slug, createdAt: new Date() } });
  await prisma.member.create({ data: { id: randomUUID(), organizationId: id, userId: person.id, role: 'owner', createdAt: new Date() } });
  expect((await (await deletionOf(person))()).status).toBe(409);
  expect(await ownersOf(id)).toEqual([person.id]);
});
