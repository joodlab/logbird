// @vitest-environment happy-dom
import { createMemoryHistory, createRootRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { demo } from '../content/demo';
import { Route as DemoRoute } from '../routes/product.demo';

/**
 * The demo page in a browser: every view the reader opens is its own history entry and URL, and Back from a view opened
 * inside the history stays on the page, both after opening it there and after arriving at its URL from a link.
 */
const root = createRootRoute({ component: Outlet });
const routeTree = root.addChildren([DemoRoute.update({ id: '/product/demo', path: '/product/demo', getParentRoute: () => root } as never)]);

let host: HTMLDivElement;
let unmount: () => void;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(() => {
  act(() => unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 20)));

async function open(...entries: string[]) {
  const history = createMemoryHistory({ initialEntries: entries });
  const router = createRouter({ routeTree, history });
  const reactRoot = createRoot(host);
  unmount = () => reactRoot.unmount();
  await act(async () => {
    reactRoot.render(createElement(RouterProvider, { router }));
    await router.load();
  });
  await settle();
  const kit = () => [...host.querySelectorAll('.demo-history *')].find((element) => element.shadowRoot)?.shadowRoot as ShadowRoot;
  const press = async (button: Element | null | undefined) => {
    expect(button).toBeTruthy();
    await act(async () => (button as HTMLElement).click());
    await settle();
  };
  return {
    url: () => `${router.state.location.pathname}${router.state.location.searchStr}`,
    index: () => router.history.location.state.__TSR_index,
    back: () => [...host.querySelectorAll('button')].find((button) => button.textContent === demo.back),
    pressed: () => host.querySelector('[aria-pressed="true"]')?.textContent,
    inKit: (text: string) => [...kit().querySelectorAll('button')].find((button) => button.textContent?.includes(text)),
    heading: () => kit().querySelector('h2')?.textContent,
    press,
    browserBack: async () => {
      await act(async () => router.history.back());
      await settle();
    },
    browserForward: async () => {
      await act(async () => router.history.forward());
      await settle();
    },
  };
}

it('goes back through the views opened inside the history, one history entry each', async () => {
  const page = await open('/product/demo');
  expect(page.pressed()).toBe(demo.views.record);
  expect(page.back()).toBeUndefined();

  await page.press(page.inKit('Quin Abel refunded the no-show fee'));
  await page.press(page.inKit('Show cause'));
  expect(page.url()).toBe('/product/demo?view=event&id=evt_fee_charged');
  expect(page.pressed()).toBeUndefined();
  await page.press(page.inKit('Night audit'));
  expect(page.url()).toBe('/product/demo?view=actor&id=night-audit');
  const deepest = page.index();

  await page.press(page.back());
  expect(page.url()).toBe('/product/demo?view=event&id=evt_fee_charged');
  expect(page.index()).toBe(deepest - 1);
  await page.press(page.back());
  expect(page.url()).toBe('/product/demo');
  expect(page.index()).toBe(deepest - 2);
  // The button is gone on a starting view, and focus is on that view's button.
  expect(page.back()).toBeUndefined();
  expect(document.activeElement?.textContent).toBe(demo.views.record);

  // Back went back in the browser's history, so Forward still leads to the views that were open.
  await page.browserForward();
  expect(page.url()).toBe('/product/demo?view=event&id=evt_fee_charged');
  expect(page.back()).toBeTruthy();
});

it('opens the sample booking from a view reached by its link, and keeps the link in the history', async () => {
  const page = await open('/elsewhere', '/product/demo?view=actor&id=usr_quin');
  expect(page.heading()).toBe('Activity by Quin Abel');
  const linked = page.index();

  await page.press(page.back());
  expect(page.url()).toBe('/product/demo');
  expect(page.index()).toBe(linked + 1);
  expect(page.pressed()).toBe(demo.views.record);

  await page.browserBack();
  expect(page.url()).toBe('/product/demo?view=actor&id=usr_quin');
});
