// @vitest-environment happy-dom
import type { MeResponse, WebhookEndpoint } from '@logbird/contracts';
import { ConfirmProvider } from '@logbird/ui/components/ui/confirm';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { list, deliveries, resend } = vi.hoisted(() => ({ list: vi.fn(), deliveries: vi.fn(), resend: vi.fn() }));
vi.mock('@/lib/api/client', () => ({
  api: { webhooks: { list, deliveries, resend, get: async (_p: string, id: string) => endpoint(id) } },
}));

import { meQuery } from '@/lib/api/queries';
import { Route } from '@/routes/_authed/_workspace/p.$projectId.settings.webhooks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SECRET = 'hook-token';
const PAGE = '/p/qa-project/settings/webhooks';
const endpoint = (id: string) =>
  ({
    id,
    url: `https://${id}.example.com/${SECRET}`,
    enabled: true,
    filterQuery: '',
    scope: null,
    deliveryWindowSeconds: null,
    lateEvents: { count: 0, since: '2026-10-25T00:00:00.000Z' },
  }) as WebhookEndpoint;
const failedPing = {
  id: 'qa-delivery-1',
  kind: 'test',
  status: 'failed',
  eventId: null,
  createdAt: '2026-11-23T00:00:00.000Z',
  attemptCount: 0,
  nextAttemptAt: null,
  attempts: [],
};

let root: Root | undefined;
beforeEach(() => {
  list.mockImplementation(async () => [endpoint('ep_a'), endpoint('ep_b')]);
  deliveries.mockImplementation(async () => ({ data: [failedPing], nextCursor: null }));
  resend.mockImplementation(async () => ({}));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 40)));

/** The real page at its real path, after `entries` were visited in this order. */
async function visit(entries: string[], role = 'owner') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const me: MeResponse = {
    user: { id: 'u_1', name: 'Rowan', email: 'rowan@example.com', image: null },
    organizations: [{ id: 'ws_1', name: 'Acme', slug: 'acme', role }],
    activeOrganizationId: 'ws_1',
  };
  client.setQueryData(meQuery().queryKey, me);
  const top = createRootRoute({ component: Outlet });
  const page = Route.update({
    id: '/_authed/_workspace/p/$projectId/settings/webhooks',
    path: PAGE.replace('qa-project', '$projectId'),
    getParentRoute: () => top,
  } as never);
  const away = createRoute({ getParentRoute: () => top, path: '/away', component: () => 'Away' });
  const router = createRouter({ history: createMemoryHistory({ initialEntries: entries }), routeTree: top.addChildren([page as never, away]) });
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
  const go = async (move: () => unknown) => {
    await act(async () => {
      move();
    });
    await settle();
  };
  return { router, go, at: () => router.history.location.href };
}

const sheet = () => document.querySelector('[role="dialog"]');
const button = (label: string, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
const logButton = (index: number) => [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Delivery log')[index];
const pressed = () => sheet()?.querySelector('[aria-pressed="true"]')?.textContent;
const escape = () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

it('opens a shared or refreshed link on its endpoint and filter', async () => {
  await visit([`${PAGE}?log=ep_b&logStatus=failed`]);
  expect(sheet()?.textContent).toContain('ep_b.example.com');
  expect(pressed()).toBe('Failed');
  expect(deliveries.mock.calls.every(([, id, query]) => id === 'ep_b' && query.status === 'failed')).toBe(true);
});

it('puts only the endpoint id and the filter in the URL', async () => {
  const { go, at } = await visit([PAGE]);
  await go(() => logButton(0)?.click());
  expect(at()).toBe(`${PAGE}?log=ep_a`);
  await go(() => button('Failed', sheet() as Element).click());
  expect(at()).toBe(`${PAGE}?log=ep_a&logStatus=failed`);
  expect(at()).not.toContain(SECRET);
  await go(() => button('All', sheet() as Element).click());
  expect(at()).toBe(`${PAGE}?log=ep_a`);
});

it('Back closes a log opened here, whatever filters were chosen, and Forward opens it again', async () => {
  const { router, go, at } = await visit(['/away', PAGE]);
  await go(() => logButton(0)?.click());
  await go(() => button('Failed', sheet() as Element).click());
  await go(() => router.history.back());
  expect(at()).toBe(PAGE);
  expect(sheet()).toBeNull();
  await go(() => router.history.forward());
  expect(pressed()).toBe('Failed');
});

it('closing returns to the page entry it was opened from, once, even when Escape is pressed twice', async () => {
  const { router, go, at } = await visit(['/away', PAGE]);
  await go(() => logButton(0)?.click());
  await go(() => {
    escape();
    escape();
  });
  expect(at()).toBe(PAGE);
  expect(sheet()).toBeNull();
  await go(() => router.history.back());
  expect(at()).toBe('/away');
});

it('closing a log opened from a link stays on the page', async () => {
  const { go, at } = await visit(['/away', `${PAGE}?log=ep_a&logStatus=failed`]);
  await go(escape);
  expect(at()).toBe(PAGE);
  expect(sheet()).toBeNull();
});

it('switches endpoint with the history, each with its own filter', async () => {
  const { router, go } = await visit([`${PAGE}?log=ep_a&logStatus=failed`, `${PAGE}?log=ep_b`]);
  expect(sheet()?.textContent).toContain('ep_b.example.com');
  expect(pressed()).toBe('All');
  await go(() => router.history.back());
  const open = [...document.querySelectorAll('[role="dialog"]')].filter((d) => d.textContent?.includes('ep_a.example.com'));
  expect(open).toHaveLength(1);
  expect(open[0]?.querySelector('[aria-pressed="true"]')?.textContent).toBe('Failed');
});

it.each(['log=123', 'log=https%3A%2F%2Fexample.com', 'logStatus=failed'])('ignores a link it cannot use: %s', async (search) => {
  await visit([`${PAGE}?${search}`]);
  expect(sheet()).toBeNull();
  expect(document.querySelectorAll('[data-testid="webhook-endpoint"]')).toHaveLength(2);
  expect(deliveries).not.toHaveBeenCalled();
});

it('shows every status for a filter it does not know', async () => {
  await visit([`${PAGE}?log=ep_a&logStatus=lost`]);
  expect(pressed()).toBe('All');
});

it('drops an endpoint the project no longer has from the URL, without asking for its deliveries', async () => {
  const { at } = await visit([`${PAGE}?log=ep_gone&logStatus=failed`]);
  expect(at()).toBe(PAGE);
  expect(deliveries).not.toHaveBeenCalled();
});

it('reads nothing for a member, link or not', async () => {
  await visit([`${PAGE}?log=ep_a`], 'member');
  expect(document.body.textContent).toContain('Only owners and admins can see webhooks');
  expect(sheet()).toBeNull();
  expect(list).not.toHaveBeenCalled();
  expect(deliveries).not.toHaveBeenCalled();
});

it('a resend shows every status again, and one that finishes after the page was left does not return to it', async () => {
  const { router, go, at } = await visit([`${PAGE}?log=ep_a&logStatus=failed`]);
  const sendAgain = async () => {
    const action = await vi.waitFor(() => {
      const dialog = sheet();
      const send = dialog && button('Send again', dialog);
      if (!send || send.disabled) throw new Error('Waiting for the failed delivery to be ready for resend');
      return send;
    });
    await go(() => action.click());
  };
  await sendAgain();
  expect(resend).toHaveBeenCalledWith('qa-project', 'ep_a', 'qa-delivery-1');
  expect(at()).toBe(`${PAGE}?log=ep_a`);

  await go(() => button('Failed', sheet() as Element).click());
  let finish: (value: unknown) => void = () => undefined;
  resend.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  await sendAgain();
  await go(() => router.history.push('/away'));
  await go(() => finish({}));
  expect(at()).toBe('/away');
});
