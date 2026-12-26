// @vitest-environment happy-dom
import type { MeResponse, WorkspaceUsage } from '@logbird/contracts';
import { ConfirmProvider } from '@logbird/ui/components/ui/confirm';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { UsageSection } from '@/components/usage/usage-section';
import { ApiRequestError } from '@/lib/api/errors';
import { workspaceDeletionKey } from '@/lib/api/lifecycle';
import { meQuery } from '@/lib/api/queries';
import { DeleteAccountSection } from './delete-account';
import { DeleteWorkspaceSection, deletionNote, heldProjects, WorkspaceDeletionProgress } from './delete-workspace';
import { releaseState } from './protection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const workspace = { id: 'ws_1', name: 'Acme', slug: 'acme' };
const me: MeResponse = {
  user: { id: 'u_1', name: 'Rowan', email: 'rowan@example.com', image: null },
  organizations: [{ ...workspace, role: 'owner', deletionRequestedAt: null }],
  activeOrganizationId: 'ws_1',
};
const deletion = {
  id: 'wd_1',
  workspaceId: 'ws_1',
  status: 'pending',
  requestedAt: '2026-12-01T00:00:00.000Z',
  completedAt: null,
  projects: { total: 2, deleted: 0 },
  error: null,
};
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let root: Root | undefined;
let asked: string[] = [];
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  asked = [];
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 30)));

async function mount(node: ReactNode, serve: (request: string) => Response) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const request = `${init.method} ${url}`;
    asked.push(`${request}${init.body ? ` ${init.body}` : ''}`);
    return serve(request);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(meQuery().queryKey, me);
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ['/workspace'] }),
    routeTree: createRootRoute({ component: () => node, notFoundComponent: () => node }),
  });
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <ConfirmProvider>
          <RouterProvider router={router as never} />
        </ConfirmProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
  return { client, router };
}

const button = (label: string) => [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === label).at(-1) as HTMLButtonElement;
async function click(label: string) {
  await act(async () => button(label).click());
  await settle();
}
async function type(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('offers each reader only the release step they can take: two different owners, one after the other', () => {
  const open = { releaseRequestedBy: null };
  const asked = { releaseRequestedBy: { id: 'u_1', name: 'Rowan' } };
  expect(releaseState(open, { id: 'u_1', owner: true })).toBe('can_request');
  expect(releaseState(open, { id: 'u_1', owner: false })).toBe('active');
  expect(releaseState(asked, { id: 'u_1', owner: true })).toBe('requested_by_me');
  expect(releaseState(asked, { id: 'u_2', owner: true })).toBe('can_confirm');
  expect(releaseState(asked, { id: 'u_3', owner: false })).toBe('waiting');
});

it('deletes a workspace only after its exact slug is typed, then records that it is being deleted', async () => {
  const { client } = await mount(<DeleteWorkspaceSection workspace={workspace} />, () => answer(202, deletion));
  await click('Delete workspace…');
  await type('delete-workspace-slug', 'Acme');
  expect(button('Delete workspace').disabled).toBe(true);
  await type('delete-workspace-slug', 'acme');
  expect(asked).toEqual([]);
  await click('Delete workspace');
  expect(asked).toEqual(['POST /api/workspace/deletion {"confirm":"acme"}']);
  expect(client.getQueryData<MeResponse>(meQuery().queryKey)?.organizations[0]?.deletionRequestedAt).toBe(deletion.requestedAt);
  expect(client.getQueryData(workspaceDeletionKey('ws_1'))).toMatchObject({ id: 'wd_1' });
});

it('names the protected projects that refuse a workspace deletion', async () => {
  const details = { projects: [{ id: 'p_1', name: 'Billing', safeguards: ['retention_lock'] }] };
  await mount(<DeleteWorkspaceSection workspace={workspace} />, () => answer(409, { error: { code: 'project_held', message: 'Held', details } }));
  await click('Delete workspace…');
  await type('delete-workspace-slug', 'acme');
  await click('Delete workspace');
  const held = document.querySelector('[data-testid="held-projects"]');
  expect(held?.textContent).toContain('Nothing was deleted.');
  expect(held?.querySelector('a')?.getAttribute('href')).toBe('/p/p_1/settings/retention');
  expect(heldProjects(new ApiRequestError(409, 'other', 'x', details))).toBeNull();
});

it('retries a failed workspace deletion, and leaves once it completes', async () => {
  let status = 'failed';
  const { client, router } = await mount(<WorkspaceDeletionProgress userId="u_1" workspace={workspace} />, (request) => {
    if (request.startsWith('POST')) status = 'completed';
    return answer(200, { ...deletion, status, completedAt: status === 'completed' ? deletion.requestedAt : null });
  });
  expect(document.body.textContent).toContain('Acme was not fully deleted');
  await click('Retry deletion');
  expect(asked.filter((a) => a.startsWith('POST'))).toEqual(['POST /api/workspace/deletion {"confirm":"acme"}']);
  expect(router.state.location.pathname).toBe('/');
  expect(client.getQueryData(workspaceDeletionKey('ws_1'))).toBeUndefined();
});

it('says what a deletion is waiting for without its code', () => {
  expect(deletionNote({ status: 'pending', error: 'ingest_pending' })).toContain('Waiting for recent events');
  expect(deletionNote({ status: 'pending', error: 'storage_unavailable' })).not.toContain('storage_unavailable');
  expect(deletionNote({ status: 'running', error: null })).toContain('several minutes');
});

it('deletes an account only with the typed email and the emailed code', async () => {
  await mount(<DeleteAccountSection userId="u_1" />, (request) =>
    request === 'GET /api/account/deletion'
      ? answer(200, { email: 'rowan@example.com', memberships: 1, blockers: [] })
      : request.endsWith('/code')
        ? answer(200, { expiresAt: '2026-12-01T00:10:00.000Z' })
        : answer(200, { success: true }),
  );
  await click('Delete account…');
  expect(button('Email me a code').disabled).toBe(true);
  await type('delete-account-email', 'rowan@example.com');
  await click('Email me a code');
  expect(button('Delete account').disabled).toBe(true);
  await type('delete-account-code', '123456');
  await click('Delete account');
  expect(asked.slice(-2)).toEqual(['POST /api/account/deletion/code', 'POST /api/account/deletion {"confirm":"rowan@example.com","code":"123456"}']);
});

it('does not offer account deletion to the only owner of a workspace', async () => {
  const blockers = [{ id: 'ws_1', name: 'Acme', slug: 'acme', deletionRequestedAt: null }];
  await mount(<DeleteAccountSection userId="u_1" />, () => answer(200, { email: 'rowan@example.com', memberships: 1, blockers }));
  expect(document.body.textContent).toContain('You are the only owner of Acme.');
  expect(button('Delete account…').disabled).toBe(true);
});

const figure = (value: number | null) => ({ value, basis: value === null ? ('unknown' as const) : ('measured' as const) });
const month = new Date().toISOString().slice(0, 7);
const usage: WorkspaceUsage = {
  workspaceId: 'ws_1',
  period: { month, from: `${month}-01T00:00:00.000Z`, to: `${month}-28T00:00:00.000Z` },
  meteredSince: '2026-01-01T00:00:00.000Z',
  events: figure(900),
  unsettledEvents: 100,
  queries: figure(null),
  storage: figure(2_000_000),
  refused: { events: figure(0), queries: figure(0), rateLimitedRequests: figure(0) },
  limits: {
    events: { limit: 1000, remaining: 0, source: 'plan' },
    queries: { limit: null, remaining: null, source: 'none' },
    resetsAt: `${month}-28T00:00:00.000Z`,
  },
  plan: { id: 'team', monthlyEvents: 1000, monthlyQueries: null },
  rateLimits: { ingest: 600, read: 120, viewerRead: 60 },
  projects: [
    { id: 'p_1', name: 'Billing', events: figure(300), storage: figure(1), days: [] },
    { id: 'p_2', name: null, events: figure(600), storage: figure(0), days: [] },
  ],
};

it('counts events still being saved toward the limit, and names a plan only when there is one', async () => {
  await mount(<UsageSection month={undefined} onMonthChange={() => undefined} workspaceId="ws_1" />, () => answer(200, usage));
  const text = document.body.textContent ?? '';
  expect(text).toContain('Plan: team');
  expect(text).toContain('Plus 100 being saved');
  expect(text).toContain('Limit reached. New events are refused until it resets.');
  expect(text).toContain('Not known');
  expect(text).not.toContain('Refused');
  expect(document.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
  expect([...document.querySelectorAll('ul li')].map((li) => li.querySelector('a')?.getAttribute('href') ?? null)).toEqual([null, '/p/p_1']);
});

it('shows no plan, limit or storage for a past month', async () => {
  const { plan: _, ...past } = usage;
  await mount(<UsageSection month="2026-01" onMonthChange={() => undefined} workspaceId="ws_1" />, () => answer(200, { ...past, limits: null }));
  expect(asked).toEqual(['GET /api/workspace/usage?month=2026-01']);
  const text = document.body.textContent ?? '';
  expect(text).not.toContain('Plan');
  expect(text).not.toContain('Storage');
  expect(document.querySelectorAll('[role="progressbar"]')).toHaveLength(0);
});
