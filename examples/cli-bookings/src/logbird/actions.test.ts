import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import { Logbird } from '@logbird/sdk';
import { jobAudit } from '@logbird/sdk/integration';
import { actions } from './actions';
import { toPrismaModels } from './prisma-models';

test('every action is named <entity>.<verb>', () => {
  for (const { action } of actions.list()) assert.match(action, /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
});

test('only fields classified safe are recorded', () => {
  const fields = { status: 'safe', email: 'personal', passwordHash: 'secret', notes: 'unclassified' };
  assert.deepEqual(toPrismaModels({ Example: { capture: 'full', fields }, Hidden: { capture: 'skip' } }), {
    Example: { capture: 'full', fields: { include: ['status'] } },
    Hidden: { capture: 'skip' },
  });
});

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
    const client = new Logbird({ endpoint: `http://127.0.0.1:${port}`, apiKey: 'not-a-real-key' });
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
