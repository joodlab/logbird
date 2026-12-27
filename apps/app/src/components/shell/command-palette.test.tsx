// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { keys } from '@/lib/api/queries';
import { CommandPalette } from './command-palette';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

/** The open palette outside a project, with the workspace pages as routes. */
async function openPalette() {
  const history = createMemoryHistory({ initialEntries: ['/projects'] });
  const rootRoute = createRootRoute();
  const paths = ['/projects', '/workspace', '/workspace/members', '/workspace/activity'];
  const router = createRouter({
    history,
    routeTree: rootRoute.addChildren(paths.map((path) => createRoute({ getParentRoute: () => rootRoute, path }))),
  });
  await router.load();
  const client = new QueryClient({ defaultOptions: { queries: { refetchOnMount: false } } });
  client.setQueryData(keys.projects, []);
  const onOpenChange = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      <RouterContextProvider router={router}>
        <QueryClientProvider client={client}>
          <CommandPalette onOpenChange={onOpenChange} open />
        </QueryClientProvider>
      </RouterContextProvider>,
    ),
  );
  /** Chooses the item with this label and waits for the navigation to land on `path`. */
  const opens = async (label: string, path: string) => {
    const item = [...document.querySelectorAll<HTMLElement>('[cmdk-item]')].find((row) => row.textContent?.trim() === label);
    expect(item, label).toBeDefined();
    await act(async () => {
      item?.click();
      await vi.waitFor(() => expect(router.state.location.pathname).toBe(path));
    });
  };
  return { onOpenChange, opens };
}

it('opens Workspace settings at /workspace, where the route picks General or Members by role', async () => {
  const palette = await openPalette();
  await palette.opens('Workspace settings', '/workspace');
  expect(palette.onOpenChange).toHaveBeenCalledWith(false);
});

it('still goes straight to Members and to Workspace activity', async () => {
  const palette = await openPalette();
  await palette.opens('Members & invites', '/workspace/members');
  await palette.opens('Workspace activity', '/workspace/activity');
});
