// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const { create, lookup } = vi.hoisted(() => ({ create: vi.fn(), lookup: vi.fn() }));
vi.mock('@/lib/api/client', () => ({ api: { cases: { create, lookup } } }));

import { OpenCaseDialog } from './open-case-dialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;

async function open() {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const onOpened = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <OpenCaseDialog onClose={() => undefined} onOpened={onOpened} open projectId="prj" />
      </QueryClientProvider>,
    ),
  );
  return { onOpened };
}
const field = (label: string) => {
  const found = [...document.querySelectorAll('label')].find((entry) => entry.textContent === label);
  return document.getElementById(found?.htmlFor ?? '') as HTMLInputElement;
};
const type = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
/** Submits the case form (the second form; the first finds the customer) and lets the focus move. */
const submit = () =>
  act(async () => {
    field('Title').form?.requestSubmit();
    await new Promise((done) => requestAnimationFrame(done));
  });

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

it('puts the focus on the title when it is the only thing missing', async () => {
  await open();
  await type(field('Tenant ID'), 'hotel_palm');
  await type(field('Environment'), 'production');
  await submit();
  const title = field('Title');
  expect(document.activeElement).toBe(title);
  expect(title.getAttribute('aria-invalid')).toBe('true');
  expect(document.getElementById(title.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Enter a title.');
  expect(create).not.toHaveBeenCalled();
});

it('puts the focus on the first field to correct when several are missing', async () => {
  await open();
  await submit();
  expect(document.activeElement).toBe(field('Tenant ID'));
  expect([field('Tenant ID'), field('Environment'), field('Title')].map((input) => input.getAttribute('aria-invalid'))).toEqual([
    'true',
    'true',
    'true',
  ]);
});

it('opens the case once the form is complete', async () => {
  create.mockImplementation(async () => ({ id: 'case_9' }));
  const { onOpened } = await open();
  await type(field('Tenant ID'), 'hotel_palm');
  await type(field('Environment'), 'production');
  await type(field('Title'), ' Rooms disappeared ');
  await submit();
  expect(create).toHaveBeenCalledWith('prj', { title: 'Rooms disappeared', tenantId: 'hotel_palm', environment: 'production' });
  expect(onOpened).toHaveBeenCalledWith({ id: 'case_9' });
});
