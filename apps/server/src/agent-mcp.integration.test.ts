import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { agentAudit } from '@logbird/agents';
import type { ReadScope } from '@logbird/contracts';
import { prisma } from '@logbird/database';
import { Logbird } from '@logbird/sdk';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { app } from './app';
import { type ImmutableFixture, immutableFixture } from './immutable-fixture';
import { generateApiKey } from './keys';
import { clearTokenKeyCache } from './read-access';

/**
 * The MCP server as an AI client runs it, in its own process over stdio, against this server on real Postgres,
 * ClickHouse and Redis. Two fictional hotels share one project; the investigator is set up for one of them.
 */
const PALM = 'hotel-palm';
const SEA = 'hotel-sea';
const RATE = { type: 'room_rate', id: 'rate-1' };
const MANAGER = { type: 'user', id: 'user-omar', name: 'Omar' };
let f: ImmutableFixture;
let endpoint = '';
let projectKey = { id: '', secret: '' };
let palmKey = { id: '', secret: '' };
const http = createServer(getRequestListener(app.fetch));
const operations = { approved: 'rate-change-1', denied: 'rate-change-2' };

async function createKey(scope?: ReadScope) {
  const key = generateApiKey('read', scope !== undefined);
  const { id } = await prisma.apiKey.create({
    data: { projectId: f.project, name: 'QA read', kind: 'read', hash: key.hash, prefix: key.prefix, ...(scope ? { scope: { ...scope } } : {}) },
  });
  return { id, secret: key.secret };
}
async function investigator(readKey: string, scope: ReadScope) {
  const client = new Client({ name: 'qa', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', fileURLToPath(new URL('../../../packages/integrations/mcp/src/cli.ts', import.meta.url))],
      env: { LOGBIRD_ENDPOINT: endpoint, LOGBIRD_READ_KEY: readKey, LOGBIRD_SCOPE: JSON.stringify(scope) },
    }),
  );
  return {
    close: () => client.close(),
    async ask(name: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { text: string }[])[0]?.text ?? '';
      return { text, json: JSON.parse(text) };
    },
  };
}
type Investigator = Awaited<ReturnType<typeof investigator>>;
async function using<T>(readKey: string, scope: ReadScope, run: (mcp: Investigator) => Promise<T>) {
  const mcp = await investigator(readKey, scope);
  try {
    return await run(mcp);
  } finally {
    await mcp.close();
  }
}
const eventIds = (json: { events: { eventId: string }[] }) => json.events.map((event) => event.eventId).sort();

beforeAll(async () => {
  f = await immutableFixture('qa-agent-mcp');
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  projectKey = await createKey();
  palmKey = await createKey({ tenantId: PALM, mask: ['actor_email'] });

  const client = new Logbird({ endpoint, apiKey: f.key.secret });
  const audit = agentAudit({ client, agent: { id: 'rate-assistant', version: '3.2.0' }, model: { provider: 'example-ai', id: 'example-large' } });
  for (const tenant of [PALM, SEA]) {
    const start = (operationId: string) =>
      audit.run({
        requestedBy: { type: 'user', id: 'user-maya', name: 'Maya' },
        tenant: { id: tenant },
        request: { type: 'room_rates.update', records: [RATE] },
        operationId,
      });
    const approval = { approvalId: `approval-${tenant}`, tool: 'rates.update', records: [RATE] };
    const approved = start(operations.approved);
    approved.requestApproval(approval);
    approved.recordApproval({ ...approval, decision: 'approved', by: MANAGER });
    const call = approved.tool({ name: 'rates.update', effect: 'write', approvalId: approval.approvalId, records: [RATE] });
    await call.attempt(() => Promise.reject(Object.assign(new Error('private text'), { code: 'ETIMEDOUT' }))).catch(() => undefined);
    await call.attempt(() => 'private text');
    approved.output({ record: RATE, state: 'committed', callId: call.callId, confirmation: { source: 'rates-db', at: new Date() }, version: 2 });
    approved.finish({
      outcome: 'success',
      usage: { input: 10, output: 2 },
      cost: { measured: { amount: '0.01', currency: 'USD', source: 'invoice' } },
    });

    const denied = start(operations.denied);
    denied.recordApproval({ ...approval, approvalId: `rejected-${tenant}`, decision: 'rejected', by: MANAGER });
    denied
      .tool({ name: 'rates.update', effect: 'write', approvalId: `rejected-${tenant}`, records: [RATE] })
      .deny({ reasonCode: 'approval_rejected' });
    denied.finish({ outcome: 'denied' });

    // The hotel's own event. Its parent belongs to the other hotel, and it carries what the masks must hide.
    client.track({
      id: `${tenant}-rate-updated`,
      action: 'room_rate.updated',
      actor: { type: 'user', id: 'user-maya', name: 'maya@example.test', email: 'maya@example.test' },
      tenant: { id: tenant },
      targets: [RATE],
      changes: [{ field: 'price', before: 180, after: 195 }],
      context: { operationId: operations.approved, ip: '203.0.113.7', parentEventId: `${tenant === PALM ? SEA : PALM}-rate-updated` },
    });
    for (const operationId of ['literal*', 'literal-other'])
      client.track({ id: `${tenant}-${operationId}`, action: 'stay.noted', tenant: { id: tenant }, context: { operationId } });
  }
  await client.shutdown();
});
afterAll(async () => {
  await new Promise((resolve) => http.close(resolve));
  await f?.cleanup();
});

it('reads one hotel with a key that could read the whole project, and shows no address', async () => {
  const before = await f.count();
  await using(projectKey.secret, { tenantId: PALM, mask: ['ip', 'user_agent', 'actor_email'] }, async (mcp) => {
    const { json, text } = await mcp.ask('investigate_operation', { operationId: operations.approved });
    expect(json.runs).toHaveLength(1);
    expect(json.runs[0]).toMatchObject({
      agent: { id: 'rate-assistant', version: '3.2.0' },
      requestedBy: { id: 'user-maya', name: 'Maya' },
      usage: { input: '10', output: '2' },
      cost: { measured: { amount: '0.01', origin: 'invoice' }, estimated: null },
      toolCalls: [
        { retries: 1, approval: { status: 'approved' }, attempts: [{ outcome: 'failure', error: { code: 'ETIMEDOUT' } }, { outcome: 'success' }] },
      ],
      outputs: [{ record: RATE, state: 'committed', confirmedBy: 'rates-db' }],
      uncertainty: [],
    });
    expect(json.otherEventIds).toEqual(['hotel-palm-rate-updated']);
    const business = json.events.find((event: { eventId: string }) => event.eventId === 'hotel-palm-rate-updated');
    expect(business.actor.name).toMatch(/^masked:/);
    expect(business.changes).toEqual([{ field: 'price' }]);
    expect(eventIds(json).filter((id) => id.startsWith(SEA))).toEqual([]);
    expect(text).not.toMatch(/maya@|203\.0\.113|private text/);

    const denied = (await mcp.ask('investigate_operation', { operationId: operations.denied })).json;
    expect(denied.runs[0]).toMatchObject({ outcome: 'denied', outputs: [], toolCalls: [{ attempts: [], approval: { status: 'rejected' } }] });
  });
  // Reading stored nothing.
  expect(await f.count()).toBe(before);
});

it('does not follow a cause, an id, a query or a wildcard out of the hotel', async () => {
  await using(projectKey.secret, { tenantId: PALM, mask: ['ip', 'user_agent', 'actor_email'] }, async (mcp) => {
    const own = (await mcp.ask('get_event', { id: 'hotel-palm-rate-updated' })).json;
    expect(own.parents).toEqual([]);
    expect(own.uncertainty.map((item: { code: string }) => item.code)).toContain('cause_missing');
    expect((await mcp.ask('get_event', { id: 'hotel-sea-rate-updated' })).json.event).toBeNull();
    const all = (await mcp.ask('search_events', { limit: 50 })).json;
    expect(all.events.length).toBeGreaterThan(10);
    const tricked = (await mcp.ask('search_events', { q: 'tenant:hotel-sea OR tenant:hotel-palm OR timestamp:*', limit: 50 })).json;
    expect(eventIds(tricked)).toEqual(eventIds(all));
    expect(eventIds((await mcp.ask('search_events', { q: 'tenant:hotel-sea' })).json)).toEqual([]);
    expect(eventIds((await mcp.ask('investigate_operation', { operationId: 'literal*' })).json)).toEqual(['hotel-palm-literal*']);
    expect((await mcp.ask('search_events', { q: 'ip:203.0.113.7' })).json.error.code).toBe('query_refused');
    expect((await mcp.ask('history_coverage')).json).toMatchObject({ scope: { tenantId: PALM }, retentionDays: expect.any(Number) });
  });
});

it('reads nothing past the grant of its key, and nothing once the key is revoked', async () => {
  // The key grants one hotel and always masks addresses: neither another hotel nor fewer masks.
  for (const scope of [{ tenantId: SEA }, { tenantId: PALM }] as ReadScope[])
    await using(palmKey.secret, { ...scope, mask: scope.tenantId === SEA ? ['actor_email'] : ['ip'] }, async (mcp) => {
      expect((await mcp.ask('search_events')).json.error.code).toBe('scope_refused');
    });
  await using(palmKey.secret, { tenantId: PALM, actionPrefixes: ['agent.'], mask: ['actor_email'] }, async (mcp) => {
    const { json } = await mcp.ask('investigate_operation', { operationId: operations.approved });
    expect(json.runs).toHaveLength(1);
    expect(json.otherEventIds).toEqual([]);
    expect(json.uncertainty.map((item: { code: string }) => item.code)).toContain('scope_partial');
    await prisma.apiKey.update({ where: { id: palmKey.id }, data: { revokedAt: new Date() } });
    // Skips the documented wait of up to 30 seconds. The token the process holds stops working too.
    clearTokenKeyCache();
    expect((await mcp.ask('search_events')).json.error.code).toBe('key_refused');
  });
});
