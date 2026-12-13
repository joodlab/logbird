// @vitest-environment happy-dom
import { SidebarProvider } from '@logbird/ui/components/ui/sidebar';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { keys, viewsQuery } from '@/lib/api/queries';
import { AppSidebar } from './app-sidebar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('marks only Explorer current on a filtered search and names the account menu links', async () => {
  const history = createMemoryHistory({ initialEntries: ['/p/demo/events?q=hotel'] });
  const route = createRootRoute();
  const events = createRoute({ getParentRoute: () => route, path: '/p/$projectId/events' });
  const router = createRouter({ history, routeTree: route.addChildren([events]) });
  await router.load();
  const client = new QueryClient({ defaultOptions: { queries: { refetchOnMount: false } } });
  client.setQueryData(keys.me, { user: { id: 'reader', name: 'Lina', email: 'lina@example.test' }, organizations: [] });
  client.setQueryData(keys.projects, []);
  client.setQueryData(viewsQuery('demo').queryKey, []);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        <RouterContextProvider router={router}>
          <QueryClientProvider client={client}>
            <SidebarProvider>
              <AppSidebar projectId="demo" />
            </SidebarProvider>
          </QueryClientProvider>
        </RouterContextProvider>,
      ),
    );
    const current = host.querySelectorAll('nav[aria-label="Project navigation"] a[aria-current="page"]');
    expect([...current].map((link) => link.textContent)).toEqual(['Explorer']);
    const account = [...host.querySelectorAll('button')].find((button) => button.textContent?.includes('lina@example.test'));
    expect(account).toBeDefined();
    act(() => account?.click());
    const links = document.querySelectorAll('a[role="menuitem"][target="_blank"]');
    expect([...links].map((link) => [link.textContent?.trim(), link.getAttribute('aria-label')])).toEqual([
      ['Product spec', 'Product spec (opens in a new tab)'],
      ['API reference', 'API reference (opens in a new tab)'],
    ]);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.clear();
    history.destroy();
  }
});
