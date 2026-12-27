import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CaseDetail, CaseSearchResponse, CustomerSummary, ExportManifest, SavedView } from '@logbird/contracts';
import { closeProjectLocks, prisma } from '@logbird/database';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { verifyExport } from '../../../packages/evidence/verify-export.mjs';
import { app } from './app';
import { type EvidenceFixture, evidenceFixture, type Person } from './evidence-fixture';
import { slowStore } from './slow-store';
import { workspaceUsage } from './usage-routes';

// A key made for this run only. The app reads it when it loads, so it is set before the imports above run.
await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  process.env.LOGBIRD_INTEGRITY_SIGNING_KEY = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  process.env.AUTH_RATE_LIMIT_PER_MINUTE = '10000';
  // A fictional plan. It limits only the workspace it is assigned to, in one test below.
  process.env.WORKSPACE_PLANS_ENABLED = 'true';
  process.env.WORKSPACE_PLANS = JSON.stringify([{ id: 'qa-no-queries', monthlyEvents: null, monthlyQueries: 0 }]);
});

const DAY = 86_400_000;
const tenant = { id: 'biz_5' };
const listing = { type: 'listing', id: 'lst_1' };
const range = { from: new Date(Date.now() - DAY).toISOString(), to: new Date(Date.now() + 60_000).toISOString() };
/** One change goes from DRAFT to PUBLISHED. The other event holds both values, in different changes. */
const published = 'change.before:"status:DRAFT" AND change.after:"status:PUBLISHED"';
let f: EvidenceFixture;
let owner: Person;
let second: Person;
let agent: Person;
let outsider: Person;

beforeAll(async () => {
  f = await evidenceFixture(['owner', 'owner', 'member', 'member']);
  [owner, second, agent, outsider] = f.people as [Person, Person, Person, Person];
  const event = { action: 'listing.changed', tenant, environment: 'production', targets: [listing] };
  await f.add({ ...event, id: 'one_change', changes: [{ field: 'status', before: 'DRAFT', after: 'PUBLISHED' }] });
  await f.add({ ...event, id: 'other_field', changes: [{ field: 'review', before: 'DRAFT', after: 'PUBLISHED' }] });
  await f.add({ ...event, id: 'attribute', 'change.after': 'PUBLISHED' });
  await f.add({
    ...event,
    id: 'expired',
    occurredAt: new Date(Date.now() - 100 * DAY).toISOString(),
    changes: [{ field: 'price', before: 5, after: 9 }],
    metadata: { commit: { record: listing, state: 'committed' } },
  });
}, 120_000);
afterEach(async () => {
  await prisma.workspaceLimit.deleteMany({ where: { organizationId: f.org } });
});
afterAll(async () => {
  await f?.cleanup();
  await closeProjectLocks();
}, slowStore(120_000));

async function ok<T>(response: Response | Promise<Response>, status = 200): Promise<T> {
  const answer = await response;
  const text = await answer.text();
  expect(answer.status, text).toBe(status);
  return JSON.parse(text) as T;
}
const code = async (response: Response | Promise<Response>) => {
  const answer = await response;
  return [answer.status, ((await answer.json()) as { error: { code: string } }).error.code];
};
/** With a limit in force every query is counted in Postgres before it runs, so the figure is exact. */
const limitQueries = (monthlyQueries: number) => {
  const data = { monthlyQueries, monthlyEvents: null, updatedAt: new Date() };
  return prisma.workspaceLimit.upsert({ where: { organizationId: f.org }, create: { organizationId: f.org, ...data }, update: data });
};
const used = async () => (await workspaceUsage(f.org)).queries.value ?? 0;
async function charged<T>(work: () => Promise<T>): Promise<[number, T]> {
  const before = await used();
  const result = await work();
  return [(await used()) - before, result];
}
const openCase = (extra: object = {}) =>
  ok<CaseDetail>(f.call(agent, '/cases', 'POST', { title: 'Listing went live', tenantId: tenant.id, environment: 'production', ...extra }), 201);

it('charges a case read once, whatever it reads inside, and nothing for changes or refused people', async () => {
  await limitQueries(1_000_000);
  const [opening, opened] = await charged(() => openCase({ record: listing, evidenceIds: ['one_change'] }));
  expect(opening).toBe(0);
  const path = `/cases/${opened.id}`;
  const search = (body: object) => () => ok(f.call(agent, `${path}/search`, 'POST', body));
  const reads: Record<string, () => Promise<unknown>> = {
    lookup: () => ok(f.call(agent, '/support/lookup', 'POST', { reference: listing.id })),
    search: search({ question: { id: 'changed', record: listing } }),
    // Two statements against the store, one request.
    'two-step search': search({ question: { id: 'failed_after', action: 'listing.changed' } }),
    related: () => ok(f.call(agent, `${path}/related`, 'POST', { eventId: 'one_change' })),
    'internal summary': () => ok(f.call(agent, `${path}/summaries/internal`)),
    'customer summary': () => ok(f.call(agent, `${path}/summaries/customer`)),
    'console search': () => ok(f.call(agent, `/events?${new URLSearchParams(range)}`)),
  };
  for (const [name, read] of Object.entries(reads)) expect((await charged(read))[0], name).toBe(1);

  const changes: Record<string, () => Promise<unknown>> = {
    open: () => ok(f.call(agent, path)),
    list: () => ok(f.call(agent, '/cases/list', 'POST', {})),
    evidence: () => ok(f.call(agent, `${path}/evidence`, 'POST', { revision: 1, set: [{ eventId: 'one_change', forCustomer: true }] })),
    settings: () => ok(f.call(agent, '/support/settings')),
  };
  for (const [name, change] of Object.entries(changes)) expect((await charged(change))[0], name).toBe(0);

  for (const [method, part, body] of [
    ['POST', 'search', { q: 'action:*' }],
    ['POST', 'related', { eventId: 'one_change' }],
    ['GET', 'summaries/internal', undefined],
    ['GET', 'summaries/customer', undefined],
  ] as const)
    for (const id of [opened.id, 'unknown'])
      expect(await charged(() => code(f.call(outsider, `/cases/${id}/${part}`, method, body))), `${part} ${id}`).toEqual([0, [404, 'not_found']]);
});

it('at the query limit refuses reads, still hides a restricted case, and lets the case be finished', async () => {
  const opened = await openCase({ evidenceIds: ['one_change'] });
  const path = `/cases/${opened.id}`;
  await limitQueries(await used());
  for (const read of [
    () => f.call(agent, `${path}/search`, 'POST', { q: 'action:*' }),
    () => f.call(agent, `${path}/summaries/customer`),
    () => f.call(agent, '/support/lookup', 'POST', { reference: listing.id }),
  ])
    expect(await code(read())).toEqual([429, 'quota_exceeded']);
  // The limit must not tell someone without access that the case exists.
  expect(await code(f.call(outsider, `${path}/summaries/customer`))).toEqual([404, 'not_found']);
  const resolved = await ok<CaseDetail>(f.call(agent, `${path}/resolve`, 'POST', { revision: 1, outcome: 'fixed', evidenceIds: ['one_change'] }));
  expect(resolved.status).toBe('resolved');
});

it('holds case reads and approved exports to the workspace’s plan, unless it has its own limit', async () => {
  const opened = await openCase();
  const request = await ok<{ id: string }>(f.call(agent, '/evidence-requests', 'POST', { ...range, format: 'csv', reason: 'Case 1185' }), 201);
  await ok(f.call(owner, `/evidence-requests/${request.id}/approve`, 'POST', {}));
  const search = () => f.call(agent, `/cases/${opened.id}/search`, 'POST', { q: 'action:*' });
  const exported = () => f.call(agent, `/evidence-requests/${request.id}/export`);
  await ok(search());
  await prisma.workspacePlan.create({ data: { organizationId: f.org, planId: 'qa-no-queries', updatedAt: new Date() } });
  try {
    expect(await code(search())).toEqual([429, 'quota_exceeded']);
    expect(await code(exported())).toEqual([429, 'quota_exceeded']);
    await limitQueries(1_000_000);
    await ok(search());
    expect((await f.download(await exported())).status).toBe(200);
  } finally {
    await prisma.workspacePlan.delete({ where: { organizationId: f.org } });
  }
});

it('exports approved evidence for a paired query once, signed, and keeps the approval when the limit refuses it', async () => {
  const request = await ok<{ id: string }>(
    f.call(agent, '/evidence-requests', 'POST', { ...range, format: 'jsonl', q: published, reason: 'Case 1184' }),
    201,
  );
  await ok(f.call(owner, `/evidence-requests/${request.id}/approve`, 'POST', {}));
  const run = (person: Person) => f.call(person, `/evidence-requests/${request.id}/export`);
  await limitQueries(await used());
  expect(await code(run(agent))).toEqual([429, 'quota_exceeded']);
  // Only the requester may run it, and that is what everyone else hears.
  expect(await code(run(owner))).toEqual([403, 'forbidden']);

  await limitQueries(1_000_000);
  const [count, file] = await charged(async () => f.download(await run(agent)));
  expect([count, file.status]).toEqual([1, 200]);
  // Reading the manifest reads no events.
  const [manifestCharge, response] = await charged(async () => f.console(agent, `/api/workspace/exports/${file.exportId}/manifest`));
  expect([manifestCharge, response.status]).toEqual([0, 200]);
  const dir = await mkdtemp(join(tmpdir(), 'logbird-cross-'));
  try {
    const exportPath = join(dir, 'export');
    await writeFile(exportPath, file.text);
    const keyText = await (await app.request('/v1/integrity/keys')).text();
    const result = await verifyExport({ exportPath, manifestText: await response.text(), keyText });
    expect(result.problems).toEqual([]);
    expect(result.manifest as ExportManifest).toMatchObject({
      file: { rows: 1 },
      query: { text: published },
      requestedBy: { id: agent.id },
      approval: { requestId: request.id, approvedBy: { id: owner.id } },
    });
    expect(file.text).toContain('"one_change"');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('gives an alert the same events as a case question and a saved view, new and old', async () => {
  const question = { id: 'value_changed', field: 'status', before: 'DRAFT', after: 'PUBLISHED' };
  const saved = await ok<SavedView>(
    f.call(agent, '/views', 'POST', { name: 'Published', description: null, state: { q: published, question } }),
    201,
  );
  // Stored before the pairs existed: the name meant an attribute, and still does.
  await prisma.savedView.create({ data: { projectId: f.project, name: 'Old', state: { q: 'change.after:PUBLISHED' } } });
  const views = (await ok<{ data: SavedView[] }>(f.call(agent, '/views'))).data;
  const [paired = '', old = ''] = ['Published', 'Old'].map((name) => views.find((view) => view.name === name)?.state.q ?? '');
  expect(paired).toBe(saved.state.q);
  expect(old).toBe('attr.change.after:PUBLISHED');

  const { id } = await openCase();
  const answer = await ok<CaseSearchResponse>(f.call(agent, `/cases/${id}/search`, 'POST', { question }));
  expect(answer).toMatchObject({ q: paired, matches: { yes: ['one_change'], undecided: [] } });

  const preview = async (query: Record<string, string>) =>
    ok<{ value: number | null; groups: { key: string; count: number }[] }>(f.call(agent, `/alerts/preview?${new URLSearchParams(query)}`));
  // Settled events only: about 15 seconds after each arrived. The one that occurred long before it arrived never counts.
  await expect.poll(async () => (await preview({ kind: 'match', q: '' })).value, { timeout: 40_000, interval: 1000 }).toBe(3);
  expect((await preview({ kind: 'match', q: paired })).value).toBe(1);
  expect((await preview({ kind: 'match', q: old })).value).toBe(1);
  expect((await preview({ kind: 'match', q: 'change.after:"review:PUBLISHED"' })).value).toBe(1);
  expect((await preview({ kind: 'match', q: 'change.after:"status:DRAFT"' })).value).toBe(0);
  expect((await preview({ kind: 'threshold', groupBy: 'target', q: paired })).groups).toEqual([{ key: 'listing:lst_1', count: 1 }]);
  const rule = await ok<{ q: string }>(f.call(owner, '/alerts', 'POST', { kind: 'match', name: 'Published', q: paired }), 201);
  expect(rule.q).toBe(paired);
  await limitQueries(1_000_000);
  expect((await charged(() => preview({ kind: 'match', q: paired })))[0]).toBe(1);
}, 90_000);

it('keeps evidence past retention in a case while a retention pause holds, and not after', async () => {
  await ok(
    f.call(owner, '/support/settings', 'PATCH', {
      customerPolicy: {
        actions: [{ action: 'listing.changed', label: 'Listing changed', fields: [{ field: 'price', label: 'Price', show: 'number' }] }],
      },
    }),
  );
  const { id } = await openCase({ record: listing });
  const path = `/cases/${id}`;
  const add = (revision: number) => f.call(agent, `${path}/evidence`, 'POST', { revision, set: [{ eventId: 'expired', forCustomer: true }] });
  const summary = () => ok<CustomerSummary>(f.call(agent, `${path}/summaries/customer`));
  expect(await code(add(1))).toEqual([422, 'evidence_unavailable']);

  const pause = await ok<{ id: string }>(f.call(owner, '/safeguards', 'POST', { kind: 'retention_pause', reason: 'Claim 77' }), 201);
  await ok(add(1));
  expect((await summary()).customer.facts).toMatchObject([{ status: 'confirmed', changes: [{ label: 'Price', before: '5', after: '9' }] }]);

  await ok(f.call(owner, `/safeguards/${pause.id}/release-request`, 'POST', {}));
  await ok(f.call(second, `/safeguards/${pause.id}/release`, 'POST', {}));
  expect((await summary()).review.withheld).toEqual([{ eventId: 'expired', reason: 'unavailable' }]);
});
