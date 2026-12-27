// @vitest-environment happy-dom
import type { AlertIncident, AlertOverview, AlertRule } from '@logbird/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRouteWithContext, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keys, webhooksQuery } from '@/lib/api/queries';
import { Route as AlertsRoute } from '@/routes/_authed/_workspace/p.$projectId.alerts';
import { alertIncident, alertOverview, alertRule } from './alert-fixtures';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The alert API, kept in memory: what the page reads after a change is what the change wrote. */
let rules: AlertRule[];
let incidents: AlertIncident[];
let overview: AlertOverview;
let requests: { method: string; path: string; body?: Record<string, unknown> }[];
let unmount: (() => void) | undefined;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function serve(input: string, init: RequestInit = {}) {
  const url = new URL(input, 'http://console.test');
  const method = init.method ?? 'GET';
  const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
  if (method !== 'GET') requests.push({ method, path: url.pathname, body });
  const open = incidents.filter((incident) => !incident.resolvedAt);
  if (/\/overview$/.test(url.pathname))
    return json({ ...overview, incidents: { open: open.length, unacknowledged: open.filter((i) => !i.acknowledgedAt).length, latest: open } });
  if (/\/preview$/.test(url.pathname)) return json({ value: 3, expected: null, groups: [], evaluatedThrough: overview.checkedAt });
  if (/\/acknowledge$/.test(url.pathname)) {
    const by = {
      acknowledgedAt: overview.checkedAt,
      acknowledgedBy: { id: 'user_lina', name: 'Lina' },
      acknowledgeNote: (body?.note as string) ?? null,
    };
    incidents = incidents.map((incident) => ({ ...incident, ...by }));
    return json({ data: incidents });
  }
  if (/\/incidents$/.test(url.pathname)) {
    const status = url.searchParams.get('status');
    return json({ data: incidents.filter((i) => !status || (status === 'open') === !i.resolvedAt), nextCursor: null });
  }
  if (method === 'POST') {
    const created = { ...alertRule(), ...body, id: 'rule_2' } as AlertRule;
    rules = [...rules, created];
    return json(created, 201);
  }
  if (method === 'PATCH') {
    rules = rules.map((rule) => ({ ...rule, ...body }));
    return json(rules[0]);
  }
  if (method === 'DELETE') {
    rules = [];
    return new Response(null, { status: 204 });
  }
  return json({ data: rules });
}

const wait = (ms = 30) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
async function until<T>(find: () => T | null | undefined | false): Promise<T> {
  for (let i = 0; i < 60; i++) {
    const found = find();
    if (found) return found;
    await wait();
  }
  throw new Error(`Not found on the page: ${find}\n${document.body.textContent}`);
}
const named = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('button, a, [role="menuitem"]')].filter(
    (el) => (el.getAttribute('aria-label') ?? el.textContent)?.trim() === name,
  );
async function click(name: string) {
  const [target] = await until(() => named(name).length > 0 && named(name));
  await act(async () => target?.click());
  await wait();
}
const says = (text: string) => document.body.textContent?.includes(text);

async function open(role: 'owner' | 'member', search = '') {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
  const lina = { id: 'user_lina', name: 'Lina', email: 'lina@example.test' };
  client.setQueryData(keys.me, { user: lina, organizations: [{ id: 'org', name: 'Example', slug: 'example', role }], activeOrganizationId: 'org' });
  client.setQueryData([...keys.organization, 'org'], {
    id: 'org',
    name: 'Example',
    invitations: [],
    members: [{ id: 'member', userId: lina.id, role, createdAt: '2026-11-01T00:00:00Z', user: lina }],
  });
  client.setQueryData(webhooksQuery('demo').queryKey, []);
  const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()();
  const authed = createRoute({ getParentRoute: () => rootRoute, id: '_authed' });
  const workspace = createRoute({ getParentRoute: () => authed, id: '_workspace' });
  const alerts = AlertsRoute.update({ id: '/p/$projectId/alerts', path: '/p/$projectId/alerts', getParentRoute: () => workspace } as never);
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [`/p/demo/alerts${search}`] }),
    routeTree: rootRoute.addChildren([authed.addChildren([workspace.addChildren([alerts as never])])]),
    context: { queryClient: client },
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root: Root = createRoot(host);
  unmount = () => {
    act(() => root.unmount());
    client.clear();
    document.body.innerHTML = '';
  };
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    );
  });
  await until(() => says('Alerts') && !document.querySelector('[data-slot="skeleton"]'));
  return router;
}

beforeEach(() => {
  rules = [alertRule({ firingGroups: 1, state: 'firing' })];
  incidents = [alertIncident()];
  overview = alertOverview();
  requests = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => serve(input, init));
});
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
});

it('lets a member read rules and acknowledge an alert, and offers no change to a rule', async () => {
  await open('member', '?rule=rule_1');
  await until(() => says('More than 5 events in 10 minutes'));
  for (const name of ['Create rule', 'Edit rule', 'Send test alert', 'More actions']) expect(named(name), name).toHaveLength(0);
  await click('Acknowledge Failed sign-ins');
  await until(() => says('Acknowledged by Lina'));
  expect(requests).toEqual([expect.objectContaining({ method: 'POST', body: { incidentIds: ['incident_1'] } })]);
});

it('does not open the new-rule form for a member, from a link or on an empty page', async () => {
  rules = [];
  incidents = [];
  await open('member', '?rule=new');
  expect(says('No alert rules')).toBe(true);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(named('Create rule')).toHaveLength(0);
});

it('creates a rule for an owner, emails them by default and opens it', async () => {
  rules = [];
  incidents = [];
  const router = await open('owner');
  await click('Create rule');
  const name = await until(() => document.querySelector<HTMLInputElement>('input[id$="-name"]'));
  const submit = await until(() => document.querySelector<HTMLButtonElement>('form button[type="submit"]'));
  // Without a name nothing is sent and the field says why.
  await act(async () => submit.click());
  await until(() => says('Enter a name.'));
  expect(requests).toEqual([]);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(name, 'Any deletion');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => submit.click());
  await until(() => router.state.location.search && (router.state.location.search as { rule?: string }).rule === 'rule_2');
  expect(requests).toEqual([
    expect.objectContaining({
      method: 'POST',
      body: expect.objectContaining({ kind: 'match', name: 'Any deletion', channels: { emails: ['user_lina'], webhookEndpointIds: [] } }),
    }),
  ]);
  await until(() => named('Edit rule').length > 0);
});

it('asks before deleting a rule, in the same sheet', async () => {
  const historyAfterDelete: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (requests.some((request) => request.method === 'DELETE') && input.includes('/incidents')) historyAfterDelete.push(input);
    return serve(input, init);
  });
  await open('owner', '?rule=rule_1');
  await click('More actions');
  await click('Delete rule');
  await until(() => says('Delete this rule and its alert history?'));
  expect(requests).toEqual([]);
  expect(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).toHaveLength(1);
  await click('Delete rule');
  await until(() => says('No alert rules'));
  expect(requests).toEqual([expect.objectContaining({ method: 'DELETE' })]);
  expect(historyAfterDelete).toEqual([]);
});

it('turns a rule back on and says when a linked rule is gone', async () => {
  rules = [alertRule({ enabled: false, state: 'disabled' })];
  incidents = [];
  await open('owner', '?rule=rule_1');
  await click('Turn on');
  expect(requests).toEqual([expect.objectContaining({ method: 'PATCH', body: { enabled: true } })]);
  unmount?.();
  await open('owner', '?rule=gone');
  expect(says('This rule was deleted.')).toBe(true);
});

it('shows delivery problems to a member without a link to settings they cannot open', async () => {
  overview = alertOverview({
    capture: [{ source: 'billing', state: 'unknown', unknownReason: 'missing', receivedAt: null, checkedAt: null, staleMinutes: 15, report: null }],
  });
  await open('member');
  expect(says('Delivery problems')).toBe(true);
  expect(says('No delivery report has arrived')).toBe(true);
  expect(document.querySelector('a[href*="settings"]')).toBeNull();
});
