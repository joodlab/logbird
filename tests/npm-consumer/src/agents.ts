// The packed agents and MCP packages: a run is recorded, sent and summarized, then the installed `logbird-mcp` command
// reads the same events as an AI client would, over stdio. The Logbird server is a stand-in;
// apps/server/src/agent-mcp.integration.test.ts uses the real one.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join } from 'node:path';
import { agentAudit } from '@logbird/agents';
import { createLinks, type Destination } from '@logbird/agents/links';
import { type AgentRunSummary, summarizeRuns } from '@logbird/agents/read';
import { createMcpServer, parseScope, type ReadScope } from '@logbird/mcp';
import { type EventInput, Logbird } from '@logbird/sdk';
import type { AuditEvent } from '@logbird/sdk/read';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { stored } from './stored.js';

const READ_KEY = 'lb_read_fictional';
const TOKEN = 'lbv1.fictional';
const scope = parseScope({ tenantId: 'hotel-palm' });
const events: AuditEvent[] = [];
const requests: string[] = [];
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://stand-in');
  const reply = (status: number, body: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  let body = '';
  for await (const chunk of request) body += String(chunk);
  if (request.method === 'POST' && url.pathname === '/v1/viewer-tokens') {
    assert.equal(request.headers.authorization, `Bearer ${READ_KEY}`);
    const asked = JSON.parse(body) as { scope: ReadScope };
    return reply(201, { token: TOKEN, expiresAt: new Date(Date.now() + 900_000).toISOString(), scope: asked.scope });
  }
  if (request.method === 'POST') {
    const sent = (JSON.parse(body) as { events: EventInput[] }).events;
    events.push(...sent.map(stored));
    return reply(202, { accepted: sent.length, ids: sent.map(({ id }) => id), rejected: [] });
  }
  requests.push(url.pathname);
  assert.equal(request.headers.authorization, `Bearer ${TOKEN}`, 'reads use the viewer token, never the key');
  if (url.pathname === '/v1/project') return reply(200, { retentionDays: 90, oldestEventAt: events[0]?.timestamp });
  if (url.pathname === '/v1/events') {
    const range = { from: url.searchParams.get('from'), to: url.searchParams.get('to') };
    return reply(200, { data: events, nextCursor: null, total: events.length, totalExact: true, range, tookMs: 0 });
  }
  const event = events.find(({ id }) => url.pathname === `/v1/events/${id}`);
  if (!event) return reply(404, { error: { code: 'not_found', message: 'none' } });
  return reply(200, { event, parents: [], payload: null, childCount: 0, operationSize: events.length });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const rate = { type: 'room_rate', id: 'rate-sea-view' };
const omar = { type: 'user', id: 'user-omar' };
const client = new Logbird({ endpoint, apiKey: 'lb_ingest_fictional' });
const audit = agentAudit({ client, agent: { id: 'rate-assistant', version: '3.2.0' }, model: { provider: 'example-ai', id: 'example-large' } });
const run = audit.run({
  requestedBy: { type: 'user', id: 'user-maya' },
  tenant: { id: scope.tenantId },
  request: { type: 'room_rates.update', records: [rate] },
  traceId: '0af7651916cd43dd8448eb211c80319c',
});
const approvalId = run.requestApproval({ tool: 'rates.update', records: [rate] });
run.recordApproval({ tool: 'rates.update', records: [rate], approvalId, decision: 'approved', by: omar });
const call = run.tool({ name: 'rates.update', effect: 'write', approvalId, records: [rate] });
assert.equal(await call.attempt(() => 195), 195);
run.output({
  record: rate,
  state: 'committed',
  callId: call.callId,
  changedFields: ['price'],
  confirmation: { source: 'rates-db', at: new Date() },
});
run.finish({ outcome: 'success' });
await client.shutdown();

const destinations: Destination[] = [{ type: 'grafana', url: 'https://grafana.example.com', tempoUid: 'tempo' }];
const [summary] = summarizeRuns(events);
assert.equal(summary?.toolCalls[0]?.approval.status, 'approved');
assert.equal(summary?.outputs[0]?.state, 'committed');
const [first] = events;
assert.ok(first);
assert.match(createLinks(destinations)(first)[0]?.url ?? '', /^https:\/\/grafana\.example\.com\//);
console.log('ok: @logbird/agents records a run and summarizes it from the stored events');

// Also available as a library, for an application that runs the server itself.
await createMcpServer({ endpoint, readKey: READ_KEY, scope }).close();

// Through the shim npm linked for `bin`, with only what an AI client passes on.
const manifest = JSON.parse(readFileSync('node_modules/@logbird/mcp/package.json', 'utf8')) as { version: string };
const pathName = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
const investigator = new Client({ name: 'npm-consumer', version: '1' });
await investigator.connect(
  new StdioClientTransport({
    command: 'logbird-mcp',
    env: {
      [pathName]: `${join(process.cwd(), 'node_modules/.bin')}${delimiter}${process.env[pathName] ?? ''}`,
      LOGBIRD_ENDPOINT: endpoint,
      LOGBIRD_READ_KEY: READ_KEY,
      LOGBIRD_SCOPE: JSON.stringify({ tenantId: scope.tenantId }),
      LOGBIRD_LINKS: JSON.stringify(destinations),
    },
  }),
);
const ask = async (name: string, args: Record<string, unknown> = {}): Promise<unknown> => {
  const result = await investigator.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[])[0]?.text ?? '';
  assert.ok(!result.isError, text);
  return JSON.parse(text);
};
assert.equal(investigator.getServerVersion()?.version, manifest.version);
const { tools } = await investigator.listTools();
assert.deepEqual(tools.map(({ name }) => name).sort(), ['get_event', 'history_coverage', 'investigate_operation', 'search_events']);
const coverage = (await ask('history_coverage')) as { scope: unknown; masks: unknown };
assert.deepEqual([coverage.scope, coverage.masks], [{ tenantId: scope.tenantId }, scope.mask]);
assert.equal(((await ask('get_event', { id: first.id })) as { event: { eventId: string } }).event.eventId, first.id);
await ask('search_events', { q: 'action:agent.*' });
const answer = (await ask('investigate_operation', { operationId: run.carrier().operationId })) as { runs: AgentRunSummary[] };
assert.deepEqual(answer.runs, JSON.parse(JSON.stringify([summary])));
await investigator.close();
server.close();
assert.ok(requests.includes('/v1/events'));
console.log('ok: the installed logbird-mcp command answers from the same events, with a viewer token for its scope');
