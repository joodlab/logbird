import type { Privacy } from './config.ts';

export interface Action {
  name: string;
  targets: string[];
  description: string;
}
export interface TemplateInput {
  app: string;
  extension: '' | '.js' | '.ts';
  hono: boolean;
  prisma: boolean;
  bullmq: boolean;
  vitest: boolean;
  actions: Action[];
  privacy: Privacy;
}

const quote = (text: string): string => `'${text.replace(/[\\']/g, '\\$&').replace(/\s+/g, ' ')}'`;

const client = `import { Logbird, type LogbirdError } from '@logbird/sdk';

const endpoint = process.env.LOGBIRD_ENDPOINT;
const apiKey = process.env.LOGBIRD_INGEST_KEY;
const enabled = Boolean(endpoint && apiKey);
if (!enabled) console.warn('Logbird is off: set LOGBIRD_ENDPOINT and LOGBIRD_INGEST_KEY to record events.');

/** Codes and counts only. An error or event object can hold what your users typed. */
export function reportAuditError({ code, status, count }: LogbirdError): void {
  console.error('Logbird', { code, status, count });
}

/** Call \`await client.shutdown()\` when the process stops, after the last request or job. */
export const client = new Logbird({
  endpoint,
  apiKey,
  enabled,
  defaults: { environment: process.env.NODE_ENV ?? 'development' },
  onError: reportAuditError,
  onDrop: (_event, { reason }) => console.error('Logbird dropped an event', { reason }),
});
`;

const actions = (input: TemplateInput) => `import { defineActions } from '@logbird/sdk';

/**
 * What this application records. The names are suggestions from its routes and queues: rename them to what the business
 * calls the action before the first event is sent, because stored events keep the name they were sent with.
 */
export const actions = defineActions({
${input.actions
  .map(
    ({ name, targets, description }) =>
      `  ${quote(name)}: { ${targets.length ? `targets: [${targets.map(quote).join(', ')}], ` : ''}description: ${quote(description)} },\n`,
  )
  .join('')}});
`;

const hono = (x: string) => `import { logbird } from '@logbird/hono';
import type { EventInput } from '@logbird/sdk';
import { type Audit, typedAudit } from '@logbird/sdk/integration';
import type { Context } from 'hono';
import { actions } from './actions${x}';
import { client, reportAuditError } from './client${x}';

/**
 * Return the signed-in user from your session, for example \`{ type: 'user', id: c.var.user.id }\`. It runs after your
 * authentication. Never take the id from the request body. Until you change this, events carry no actor.
 */
function actor(_c: Context): EventInput['actor'] {
  return undefined;
}

/** Install once on the root app, before the routes: \`app.use(capture)\`. */
export const capture = logbird({ client, actor, onError: reportAuditError });

/** In a handler, after the write has committed: \`auditFor(c)('booking.cancelled', { targets: [...] })\`. */
export const auditFor = (c: { var: { audit: Audit } }) => typedAudit(c.var.audit, actions);
`;

const worker = (x: string) => `import { type AuditCarrier, type JobAuditOptions, jobAudit, typedAudit } from '@logbird/sdk/integration';
import { actions } from './actions${x}';
import { client, reportAuditError } from './client${x}';

/**
 * The audit function of one job. Put \`await c.var.audit.carrier()\` in the job's data when you enqueue it and pass it
 * here: the job's events then name the person who asked for it. Without it the actor is the scheduler.
 */
export function auditForJob(job: JobAuditOptions['job'], carrier?: AuditCarrier) {
  return typedAudit(jobAudit({ client, job, onError: reportAuditError, ...(carrier ? { carrier } : {}) }), actions);
}
`;

const models = `import type { PrismaCapture } from '@logbird/prisma';
import privacy from './privacy.json' with { type: 'json' };

export interface ModelPrivacy {
  capture: string;
  primaryKey?: string | string[];
  fields?: Record<string, string>;
}

/**
 * Turns privacy.json into capture policies. Only fields classified \`safe\` are recorded. Fields that are personal,
 * secret, unclassified or not listed never reach an event. The primary key is always recorded, as the event's target.
 */
export function toPrismaModels(classified: Record<string, ModelPrivacy>): Record<string, PrismaCapture> {
  return Object.fromEntries(
    Object.entries(classified).map(([model, { capture, primaryKey, fields = {} }]): [string, PrismaCapture] => {
      const key = primaryKey === undefined ? {} : { primaryKey };
      if (capture === 'summary') return [model, { capture, ...key }];
      if (capture !== 'full') return [model, { capture: 'skip' }];
      const include = Object.keys(fields).filter((field) => fields[field] === 'safe');
      return [model, { capture, ...key, fields: { include } }];
    }),
  );
}

export const prismaModels = toPrismaModels(privacy.models);
`;

const prisma = (input: TemplateInput) => `import { logbirdPrisma } from '@logbird/prisma';
import { client } from './client${input.extension}';
import { prismaModels } from './prisma-models${input.extension}';

/**
 * Extend the client your application uses: \`new PrismaClient(…).$extends(prismaAudit)\`. Wrap a request's writes in
 * \`withPrismaAudit(c.var.audit, () => …)\` to record who made them. Other writes name the system actor below.
 */
export const prismaAudit = logbirdPrisma({
  client,
  models: prismaModels,
  defaultCapture: { capture: 'skip' },
  systemActor: { type: 'system', id: ${quote(input.app)} },
  onError: () => console.error('Logbird could not record a Prisma write'),
});
`;

function test(input: TemplateInput): string {
  const x = input.extension;
  return `import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from ${input.vitest ? "'vitest'" : "'node:test'"};
import { Logbird } from '@logbird/sdk';
import { jobAudit } from '@logbird/sdk/integration';
import { actions } from './actions${x}';
${input.prisma ? `import { toPrismaModels } from './prisma-models${x}';\n` : ''}
test('every action is named <entity>.<verb>', () => {
  for (const { action } of actions.list()) assert.match(action, /^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$/);
});
${
  input.prisma
    ? `
test('only fields classified safe are recorded', () => {
  const fields = { status: 'safe', email: 'personal', passwordHash: 'secret', notes: 'unclassified' };
  assert.deepEqual(toPrismaModels({ Example: { capture: 'full', fields }, Hidden: { capture: 'skip' } }), {
    Example: { capture: 'full', fields: { include: ['status'] } },
    Hidden: { capture: 'skip' },
  });
});
`
    : ''
}
// The server below stands in for Logbird. This shows what the application sends, not that your project received it.
test('an event leaves the process with its action and without secrets', async () => {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      bodies.push(body);
      const ids = (JSON.parse(body) as { events: { id: string }[] }).events.map((event) => event.id);
      response.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted: ids.length, ids, rejected: [], warnings: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const client = new Logbird({ endpoint: \`http://127.0.0.1:\${port}\`, apiKey: 'not-a-real-key' });
    const { action, targets } = actions.list()[0] ?? { action: 'example.updated', targets: [] };
    const audit = jobAudit({ client, job: { id: 'job_1', name: 'example' } });
    audit(action, { targets: targets.map((type) => ({ type, id: 'example_1' })), metadata: { password: 'hunter2' } });
    await audit.pending();
    await client.shutdown();
    const [body = ''] = bodies;
    assert.ok(body.includes(action));
    assert.doesNotMatch(body, /hunter2/);
  } finally {
    server.close();
  }
});
`;
}

/** The files of the integration, by name inside the application's logbird folder. */
export function templates(input: TemplateInput): Record<string, string> {
  const x = input.extension;
  return {
    'privacy.json': `${JSON.stringify(input.privacy, null, 2)}\n`,
    'client.ts': client,
    'actions.ts': actions(input),
    ...(input.hono ? { 'hono.ts': hono(x) } : {}),
    ...(input.bullmq ? { 'worker.ts': worker(x) } : {}),
    ...(input.prisma ? { 'prisma-models.ts': models, 'prisma.ts': prisma(input) } : {}),
    'actions.test.ts': test(input),
  };
}
