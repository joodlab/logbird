// @vitest-environment happy-dom
import type { EvidenceRequest, EvidenceSchedule, Safeguard } from '@logbird/contracts';
import { ConfirmProvider } from '@logbird/ui/components/ui/confirm';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

type Role = 'owner' | 'admin' | 'member';
const { viewer, fetchMock } = vi.hoisted(() => ({ viewer: { id: 'usr_me', role: 'member' as Role, owners: 2 }, fetchMock: vi.fn() }));
vi.stubGlobal('fetch', fetchMock);
const session = () => ({ user: { id: viewer.id }, activeOrganizationId: 'org_1', organizations: [{ id: 'org_1', role: viewer.role }] });
vi.mock('@/lib/api/queries', async (original) => ({
  ...(await original<typeof import('@/lib/api/queries')>()),
  meQuery: () => ({ queryKey: ['me'], queryFn: async () => session() }),
}));
vi.mock('@/lib/organization', async (original) => ({
  ...(await original<typeof import('@/lib/organization')>()),
  useOrganization: () => ({ me: { data: session() }, owners: viewer.owners, org: { data: {} } }),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), loading: vi.fn() } }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search: _search,
    children,
    ...rest
  }: {
    to: string;
    params?: { projectId: string };
    search?: unknown;
    children?: ReactNode;
  }) => (
    <a href={to.replace('$projectId', params?.projectId ?? '')} {...rest}>
      {children}
    </a>
  ),
}));

import { EvidenceRequests } from './evidence-requests';
import { RequireApprovalDialog, Safeguards } from './safeguards';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;

const person = (id: string, name: string) => ({ id, name });
const me = person('usr_me', 'Maya Ito');
const other = person('usr_other', 'Nour Haddad');
const request = (id: string, fields: Partial<EvidenceRequest>): EvidenceRequest => ({
  id,
  projectId: 'prj',
  format: 'jsonl-evidence',
  from: '2026-12-01T00:00:00.000Z',
  to: '2026-12-20T00:00:00.000Z',
  q: '',
  reason: `Reason of ${id}`,
  status: 'pending',
  requestedBy: me,
  scheduleId: null,
  createdAt: '2026-12-20T09:00:00.000Z',
  decidedBy: null,
  decidedAt: null,
  decisionNote: null,
  expiresAt: null,
  lastExportId: null,
  lastExportedAt: null,
  ...fields,
});
const approval = { status: 'approved', decidedBy: other, decidedAt: '2026-12-21T09:00:00.000Z', expiresAt: '2026-12-28T09:00:00.000Z' } as const;
const requests = [
  request('mine_pending', {}),
  request('theirs_pending', { requestedBy: other }),
  request('mine_approved', { ...approval }),
  request('theirs_approved', { ...approval, requestedBy: other, decidedBy: me }),
];
const safeguard = (id: string, fields: Partial<Safeguard>): Safeguard => ({
  id,
  projectId: 'prj',
  kind: 'export_approval',
  reason: `Reason of ${id}`,
  createdBy: other,
  createdAt: '2026-12-20T09:00:00.000Z',
  storageLimitDays: null,
  releaseRequestedBy: null,
  releaseRequestedAt: null,
  releasedBy: null,
  releasedAt: null,
  ...fields,
});
const asked = (by: typeof me) => ({ releaseRequestedBy: by, releaseRequestedAt: '2026-12-22T09:00:00.000Z' });
const schedule: EvidenceSchedule = {
  id: 'sch_1',
  projectId: 'prj',
  cadence: 'monthly',
  format: 'jsonl-evidence',
  q: '',
  reason: 'Monthly archive',
  createdBy: other,
  createdAt: '2026-12-01T09:00:00.000Z',
  nextRunAt: null,
  disabledReason: 'owner_left',
};

interface Lists {
  'evidence-requests'?: EvidenceRequest[];
  safeguards?: Safeguard[];
  'evidence-schedules'?: EvidenceSchedule[];
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** What the server holds: every list these pages read, by the last part of its path. A new safeguard joins its list. */
function serve(lists: Lists) {
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const name = url.split('/').at(-1) as keyof Lists;
    if (init.method === 'POST' && name === 'safeguards') {
      const placed = safeguard('placed', JSON.parse(String(init.body)));
      lists.safeguards = [...(lists.safeguards ?? []), placed];
      return json(placed, 201);
    }
    return json({ data: lists[name] ?? [] });
  });
}
const asks = () => fetchMock.mock.calls.map(([url, init]) => `${init.method} ${url}`);

async function settle(until: () => unknown) {
  for (let turn = 0; turn < 50 && !until(); turn++) await act(() => new Promise((done) => setTimeout(done, 0)));
}
async function render(who: { role: Role; owners?: number }, page: ReactNode, ready: string) {
  Object.assign(viewer, { owners: 2 }, who);
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <ConfirmProvider>{page}</ConfirmProvider>
      </QueryClientProvider>,
    ),
  );
  // The lists and the session are read after the first paint.
  await settle(() => host.querySelector(ready));
  return host;
}
const buttons = (within: Element | null | undefined) => [...(within?.querySelectorAll('button') ?? [])].map((b) => b.textContent?.trim());
const rowOf = (host: HTMLElement, reason: string) => [...host.querySelectorAll('li')].find((row) => row.textContent?.includes(reason));
const press = (within: ParentNode, label: string) =>
  act(async () => [...within.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)?.click());

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  fetchMock.mockReset();
});

const requestsPage = <EvidenceRequests onRequest={() => undefined} projectId="prj" />;
const safeguardsPage = <Safeguards onRequire={() => undefined} projectId="prj" />;

it('lets an admin decide someone else’s request, and download only their own approved one', async () => {
  serve({ 'evidence-requests': requests });
  const host = await render({ role: 'admin' }, requestsPage, '[data-testid="evidence-requests"]');
  expect(buttons(rowOf(host, 'mine_pending'))).toEqual(['Cancel request']);
  expect(buttons(rowOf(host, 'theirs_pending'))).toEqual(['Approve', 'Reject', 'Cancel request']);
  expect(buttons(rowOf(host, 'mine_approved'))).toEqual(['Download', 'Cancel request']);
  expect(buttons(rowOf(host, 'theirs_approved'))).toEqual(['Cancel request']);
  expect(rowOf(host, 'theirs_approved')?.textContent).toContain('Only the requester can download it');
});

it('lets a member act only on their own requests', async () => {
  serve({ 'evidence-requests': requests });
  const host = await render({ role: 'member' }, requestsPage, '[data-testid="evidence-requests"]');
  expect(buttons(rowOf(host, 'mine_pending'))).toEqual(['Cancel request']);
  expect(buttons(rowOf(host, 'theirs_pending'))).toEqual([]);
  expect(buttons(rowOf(host, 'mine_approved'))).toEqual(['Download', 'Cancel request']);
  expect(buttons(rowOf(host, 'theirs_approved'))).toEqual([]);
});

it('offers the manifest of a finished export, and nothing else, once a request is closed', async () => {
  serve({ 'evidence-requests': [request('done', { status: 'expired', lastExportId: 'exp_1', lastExportedAt: '2026-12-22T09:00:00.000Z' })] });
  const host = await render({ role: 'owner' }, requestsPage, '[data-testid="evidence-requests"]');
  expect(buttons(rowOf(host, 'done'))).toEqual(['Download manifest']);
});

it('says when every export of the project needs approval, and not once the rule is released', async () => {
  serve({ 'evidence-requests': requests, safeguards: [safeguard('rule', {})] });
  const host = await render({ role: 'member' }, requestsPage, '[data-testid="approval-required"]');
  expect(host.querySelector('[data-testid="approval-required"]')?.textContent).toBe('Every export of this project needs an approved request.');
  act(() => root?.unmount());

  serve({ 'evidence-requests': requests, safeguards: [safeguard('rule', { releasedBy: other, releasedAt: '2026-12-23T09:00:00.000Z' })] });
  const released = await render({ role: 'member' }, requestsPage, '[data-testid="evidence-requests"]');
  await settle(() => asks().some((ask) => ask.endsWith('/safeguards')));
  expect(released.querySelector('[data-testid="approval-required"]')).toBeNull();
});

it('hides schedules from a member when there are none, and shows a stopped one to everyone', async () => {
  serve({ 'evidence-requests': requests });
  const empty = await render({ role: 'member' }, requestsPage, '[data-testid="evidence-requests"]');
  expect(empty.querySelector('[data-testid="evidence-schedules"]')).toBeNull();
  act(() => root?.unmount());

  serve({ 'evidence-requests': requests, 'evidence-schedules': [schedule] });
  const host = await render({ role: 'member' }, requestsPage, '[data-testid="evidence-schedules"]');
  const section = host.querySelector('[data-testid="evidence-schedules"]');
  expect(section?.textContent).toContain('Stopped: Nour Haddad left the workspace.');
  expect(buttons(section)).toEqual([]);
});

it('takes two owners to release the export approval rule, and either can withdraw the request', async () => {
  serve({ safeguards: [safeguard('untouched', {}), safeguard('asked_by_me', asked(me)), safeguard('asked_by_other', asked(other))] });
  const host = await render({ role: 'owner' }, safeguardsPage, '[data-testid="safeguards"]');
  expect(buttons(rowOf(host, 'untouched'))).toEqual(['Request release']);
  expect(buttons(rowOf(host, 'asked_by_me'))).toEqual(['Withdraw request']);
  expect(rowOf(host, 'asked_by_me')?.textContent).toContain('You requested its release. Another owner must confirm it.');
  expect(buttons(rowOf(host, 'asked_by_other'))).toEqual(['Release…', 'Withdraw request']);

  await press(rowOf(host, 'asked_by_other') as HTMLElement, 'Withdraw request');
  await settle(() => asks().filter((ask) => ask === 'GET /api/projects/prj/safeguards').length > 1);
  expect(asks()).toContain('DELETE /api/projects/prj/safeguards/asked_by_other/release-request');
});

it('does not offer a release that the only owner could never finish', async () => {
  serve({ safeguards: [safeguard('untouched', {})] });
  const host = await render({ role: 'owner', owners: 1 }, safeguardsPage, '[data-testid="safeguards"]');
  expect(buttons(rowOf(host, 'untouched'))).toEqual([]);
  expect(rowOf(host, 'untouched')?.textContent).toContain('Releasing it takes two owners.');
  expect(rowOf(host, 'untouched')?.querySelector('a')?.getAttribute('href')).toBe('/workspace/members');
});

it('shows an admin who is not an owner where a release stands, with nothing to press', async () => {
  serve({ safeguards: [safeguard('untouched', {}), safeguard('asked_by_other', asked(other))] });
  const host = await render({ role: 'admin' }, safeguardsPage, '[data-testid="safeguards"]');
  expect(buttons(host)).toEqual([]);
  expect(rowOf(host, 'asked_by_other')?.textContent).toContain('Nour Haddad requested its release. Another owner must confirm it.');
});

it('lists a retention lock and pause with their storage limit, and sends their management to retention settings', async () => {
  serve({
    safeguards: [
      safeguard('lock', { kind: 'retention_lock', storageLimitDays: 3650 }),
      safeguard('pause', { kind: 'retention_pause', storageLimitDays: 3650 }),
    ],
  });
  const host = await render({ role: 'owner' }, safeguardsPage, '[data-testid="safeguards"]');
  for (const reason of ['lock', 'pause']) {
    const row = rowOf(host, `Reason of ${reason}`);
    expect(row?.querySelector('[data-testid="storage-limit"]')?.textContent).toContain('3,650 days');
    expect(buttons(row)).toEqual([]);
    expect(row?.querySelector('a')?.getAttribute('href')).toBe('/p/prj/settings/retention');
    expect(row?.querySelector('a')?.textContent).toBe('Open retention settings');
  }
  expect(host.querySelector('[data-testid="retention-pointer"]')).toBeNull();
});

it('gives a member nothing to place', async () => {
  serve({});
  const host = await render({ role: 'member' }, safeguardsPage, '[data-slot="empty-state"], h2, h3, p');
  expect(host.textContent).toContain('No safeguards on this project');
  expect(buttons(host)).toEqual([]);
  expect(host.querySelector('[data-testid="retention-pointer"]')).toBeNull();
});

it('keeps released safeguards behind one button', async () => {
  serve({ safeguards: [safeguard('lifted', { kind: 'retention_pause', releasedBy: me, releasedAt: '2026-12-23T09:00:00.000Z' })] });
  const host = await render({ role: 'owner' }, safeguardsPage, 'button');
  expect(host.textContent).toContain('No safeguards on this project');
  expect(host.textContent).not.toContain('Reason of lifted');
  await press(host, 'Show released safeguards');
  const released = host.querySelector('[data-testid="released-safeguards"]');
  expect(released?.textContent).toContain('Reason of lifted');
  expect(released?.textContent).toContain('Released by Maya Ito');
  expect(buttons(released)).toEqual([]);
  expect(released?.querySelector('a')).toBeNull();
});

it('places the export approval rule with a reason, then reads the shared safeguard list again', async () => {
  serve({});
  const host = await render(
    { role: 'admin' },
    <>
      {safeguardsPage}
      <RequireApprovalDialog onClose={() => undefined} open projectId="prj" />
    </>,
    '[data-testid="retention-pointer"]',
  );
  const form = document.querySelector('form') as HTMLFormElement;
  await act(async () => form.requestSubmit());
  expect(form.querySelector('[role="alert"]')?.textContent).toBe('Say why, in at least 3 characters.');
  expect(asks().filter((ask) => ask.startsWith('POST'))).toEqual([]);

  const input = form.querySelector('input') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, ' Dispute SUP-1 ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => form.requestSubmit());
  await settle(() => host.querySelector('[data-testid="safeguards"]'));
  const placed = fetchMock.mock.calls.find(([, init]) => init.method === 'POST');
  expect(placed?.[0]).toBe('/api/projects/prj/safeguards');
  expect(JSON.parse(placed?.[1].body)).toEqual({ kind: 'export_approval', reason: 'Dispute SUP-1' });
  expect(rowOf(host, 'Dispute SUP-1')?.textContent).toContain('Export approval');
});
