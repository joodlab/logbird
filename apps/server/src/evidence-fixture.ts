import { randomUUID } from 'node:crypto';
import { prisma, withProjectLock } from '@logbird/database';
import { app } from './app';
import { purgeProjectEvents } from './clickhouse';
import { drainExportAudits } from './export-stream';
import { ingest } from './ingest';
import { generateApiKey } from './keys';
import { drainTestAudit } from './test-audit';

const MAILPIT = process.env.MAILPIT_URL ?? 'http://127.0.0.1:8025';

export type Person = { id: string; name: string; cookie: string };
type Role = 'owner' | 'admin' | 'member';

/** A fictional workspace with one project (90 days) and one signed-in person per requested role. */
export async function evidenceFixture(roles: Role[]) {
  const org = randomUUID();
  const project = `qa-evidence-${randomUUID()}`;
  const users: string[] = [];
  await prisma.organization.create({ data: { id: org, name: 'QA Evidence', slug: org, createdAt: new Date() } });
  await prisma.project.create({ data: { id: project, organizationId: org, name: 'QA Evidence', slug: project, retentionDays: 90 } });
  const request = (cookie: string, path: string, method = 'GET', body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie, 'Content-Type': 'application/json', Origin: process.env.APP_URL ?? 'http://localhost:4600' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  async function join(role: Role): Promise<Person> {
    const email = `qa-evidence-${randomUUID()}@example.test`;
    await request('', '/api/auth/email-otp/send-verification-otp', 'POST', { email, type: 'sign-in' });
    const mailbox = await (await fetch(`${MAILPIT}/api/v1/messages?limit=100`)).json();
    const message = mailbox.messages.find((m: { To: { Address: string }[] }) => m.To.some((t) => t.Address === email));
    const content = await (await fetch(`${MAILPIT}/api/v1/message/${message?.ID}`)).json();
    const login = await request('', '/api/auth/sign-in/email-otp', 'POST', { email, otp: content.Text?.match(/\b\d{6}\b/)?.[0] });
    if (login.status !== 200) throw new Error('Fixture sign-in failed');
    const { user } = await login.json();
    users.push(user.id);
    await prisma.member.create({ data: { id: randomUUID(), organizationId: org, userId: user.id, role, createdAt: new Date() } });
    await prisma.session.updateMany({ where: { userId: user.id }, data: { activeOrganizationId: org } });
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    return { id: user.id, name: user.name || user.email, cookie };
  }
  const people: Person[] = [];
  for (const role of roles) people.push(await join(role));
  return {
    org,
    project,
    people,
    /** Console call under `/api/projects/:projectId`. */
    call: (person: Person, path: string, method = 'GET', body?: unknown) => request(person.cookie, `/api/projects/${project}${path}`, method, body),
    /** Console call anywhere. */
    console: (person: Person, path: string, method = 'GET', body?: unknown) => request(person.cookie, path, method, body),
    v1: (secret: string, path: string, method = 'GET', body?: unknown) =>
      app.request(`/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    async readKey(scope?: object) {
      const key = generateApiKey('read');
      const row = await prisma.apiKey.create({
        data: { projectId: project, name: 'QA read key', kind: 'read', hash: key.hash, prefix: key.prefix, ...(scope ? { scope } : {}) },
      });
      return { id: row.id, secret: key.secret };
    },
    add: (event: object) => ingest(project, { action: 'booking.created', actor: { id: 'usr_lina', name: 'Lina Haddad' }, ...event }),
    /** Reads a whole download and waits until its outcome is recorded. */
    async download(response: Response) {
      const text = await response.text();
      await drainExportAudits();
      return { status: response.status, exportId: response.headers.get('X-Logbird-Export-Id') ?? '', text };
    },
    audited: async () =>
      (await prisma.auditOutbox.findMany({ where: { stream: `ws:${org}` }, orderBy: { createdAt: 'asc' } })).map(
        (row) => (row.payload as { action: string }).action,
      ),
    async cleanup() {
      await drainTestAudit(org);
      await prisma.projectSafeguard.deleteMany({ where: { projectId: project } });
      for (const stream of [project, `ws:${org}`]) await withProjectLock(stream, () => purgeProjectEvents(stream));
      await prisma.exportManifest.deleteMany({ where: { organizationId: org } });
      await prisma.exportLease.deleteMany({ where: { workspaceId: org } });
      await prisma.organization.deleteMany({ where: { id: org } });
      await prisma.user.deleteMany({ where: { id: { in: users } } });
    },
  };
}
export type EvidenceFixture = Awaited<ReturnType<typeof evidenceFixture>>;
