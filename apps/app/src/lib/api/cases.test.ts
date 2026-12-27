import { afterEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.stubGlobal('fetch', fetchMock);

import { caseAccessChanges, caseSearchQuery, sendCaseChange, sendCaseChanges } from './cases';
import { api } from './client';

const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const detail = {
  id: 'case_1',
  title: 'Rooms disappeared',
  status: 'open',
  tenantId: 'hotel_palm',
  environment: 'production',
  record: null,
  ticketRef: 'SUP-1',
  visibility: 'restricted',
  assignee: null,
  createdAt: '2026-12-20T09:00:00.000Z',
  updatedAt: '2026-12-20T09:00:00.000Z',
  revision: 4,
  url: 'https://logbird.example.test/p/prj/cases/case_1',
  ticketUrl: null,
  question: null,
  createdBy: null,
  evidence: [],
  grants: [],
  history: [],
  permissions: { edit: true, manage: false },
};
afterEach(() => fetchMock.mockReset());

describe('support case requests', () => {
  it('sends customer references in the body, never in the URL', async () => {
    const range = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-20T00:00:00.000Z' };
    fetchMock.mockImplementationOnce(async () => answer({ q: '', range, data: [], withoutTenant: 0, complete: true }));
    await api.cases.lookup('prj', { reference: 'guest@example.test' });
    fetchMock.mockImplementationOnce(async () => answer({ data: [], nextCursor: null }));
    await api.cases.list('prj', { ticketRef: 'SUP-1', tenantId: 'hotel_palm' });
    for (const [url] of fetchMock.mock.calls) expect(url).not.toMatch(/guest|SUP|palm|\?/);
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).toEqual({ reference: 'guest@example.test' });
  });

  it.each([
    [{ kind: 'update', title: 'x' }, 'PATCH', '', { title: 'x' }],
    [{ kind: 'share', grants: [] }, 'PUT', '/grants', { grants: [] }],
    [{ kind: 'evidence', remove: ['evt_1'] }, 'POST', '/evidence', { remove: ['evt_1'] }],
    [{ kind: 'resolve', outcome: 'not_reproduced' }, 'POST', '/resolve', { outcome: 'not_reproduced' }],
    [{ kind: 'reopen', note: 'again' }, 'POST', '/reopen', { note: 'again' }],
  ] as const)('sends the loaded revision with $0.kind', async (change, method, path, body) => {
    fetchMock.mockImplementationOnce(async () => answer(detail));
    await sendCaseChange('prj', detail, structuredClone(change) as Parameters<typeof sendCaseChange>[2]);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`/api/projects/prj/cases/case_1${path}`);
    expect(init.method).toBe(method);
    expect(JSON.parse(init.body)).toEqual({ ...body, revision: 4 });
  });

  it('shares before a handover can end access, using the revision returned by the grants request', async () => {
    fetchMock.mockImplementationOnce(async () => answer({ ...detail, revision: 5 }));
    fetchMock.mockImplementationOnce(async () => answer({ ...detail, revision: 6 }));
    const changes = caseAccessChanges(
      { visibility: 'restricted', assignee: { memberId: 'mem_1', name: 'Sam' }, grants: [] },
      {
        assigneeMemberId: 'mem_2',
        visibility: 'restricted',
        grants: [{ memberId: 'mem_3', name: 'Alex', access: 'view' }],
      },
    );
    const saved = await sendCaseChanges('prj', detail, changes);
    expect(fetchMock.mock.calls.map(([, init]) => [init.method, JSON.parse(init.body)])).toEqual([
      ['PUT', { grants: [{ memberId: 'mem_3', access: 'view' }], revision: 4 }],
      ['PATCH', { assigneeMemberId: 'mem_2', revision: 5 }],
    ]);
    expect(saved.revision).toBe(6);
  });

  it('stops a series at the first change the server refuses', async () => {
    fetchMock.mockImplementationOnce(
      async () => new Response(JSON.stringify({ error: { code: 'case_changed', message: 'The case changed.' } }), { status: 409 }),
    );
    await expect(
      sendCaseChanges('prj', detail, [
        { kind: 'update', title: 'x' },
        { kind: 'share', grants: [] },
      ]),
    ).rejects.toMatchObject({ code: 'case_changed' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the first page’s range on later pages', () => {
    const { getNextPageParam } = caseSearchQuery('prj', 'case_1', { q: 'action:*' });
    const range = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-20T00:00:00.000Z' };
    const next = getNextPageParam as unknown as (last: unknown) => unknown;
    expect(next({ range, nextCursor: 'c1' })).toEqual({ ...range, cursor: 'c1' });
    expect(next({ range, nextCursor: null })).toBeUndefined();
  });
});
