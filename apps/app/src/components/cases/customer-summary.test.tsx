// @vitest-environment happy-dom
import type { CaseDetail, CustomerSummary } from '@logbird/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const { customerSummary, settings, viewer } = vi.hoisted(() => ({ customerSummary: vi.fn(), settings: vi.fn(), viewer: { isAdmin: false } }));
vi.mock('@/lib/api/client', () => ({ api: { cases: { customerSummary, settings } } }));
vi.mock('@/lib/permissions', () => ({ useCan: () => viewer }));

import { CustomerSummaryPanel } from './customer-summary';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;

const summary = (review: CustomerSummary['review']): CustomerSummary => ({
  audience: 'customer',
  generatedAt: '2026-12-27T10:00:00.000Z',
  customer: { facts: [], gaps: [], text: 'There is nothing we can describe here yet.' },
  review,
});
const wording = (actions: unknown[]) => ({ ticketUrlTemplate: null, customerPolicy: { actions } });

async function render(isAdmin: boolean) {
  viewer.isAdmin = isAdmin;
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const onEditWording = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <CustomerSummaryPanel detail={{ id: 'case_1' } as CaseDetail} onEditWording={onEditWording} projectId="prj" />
      </QueryClientProvider>,
    ),
  );
  // The summary and the settings are read after the first paint.
  for (let turn = 0; turn < 50 && !host.querySelector('[data-testid="customer-text"]'); turn++)
    await act(() => new Promise((done) => setTimeout(done, 0)));
  return { host, onEditWording };
}

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

it('lists every value left out, also when one event leaves the same field out twice', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const twice = { eventId: 'evt_1', field: 'status', reason: 'not_confirmed' } as const;
  customerSummary.mockImplementation(async () =>
    summary({ included: ['evt_1'], withheld: [{ eventId: 'evt_2', reason: 'not_selected' }], valuesWithheld: [twice, twice] }),
  );
  settings.mockImplementation(async () => wording([{ action: 'booking.update', label: 'Your booking was changed', fields: [] }]));
  const { host } = await render(false);
  const rows = [...host.querySelectorAll('[data-testid="customer-left-out"] li')].map((row) => row.textContent);
  expect(rows).toEqual(['evt_2Not marked for the customer', 'evt_1The value of status: not confirmed', 'evt_1The value of status: not confirmed']);
  // React reports two children with one key through console.error.
  expect(errors.mock.calls.filter(([message]) => String(message).includes('same key'))).toEqual([]);
});

it('says the summary describes nothing without customer wording, and lets only an admin set it', async () => {
  customerSummary.mockImplementation(async () => summary({ included: [], withheld: [], valuesWithheld: [] }));
  settings.mockImplementation(async () => wording([]));
  const member = await render(false);
  const notice = () => document.querySelector('[data-testid="no-customer-wording"]');
  for (let turn = 0; turn < 50 && !notice(); turn++) await act(() => new Promise((done) => setTimeout(done, 0)));
  expect(notice()?.textContent).toContain('A workspace owner or admin can set it.');
  expect(notice()?.querySelector('button')).toBeNull();
  expect(member.host.querySelector('[data-testid="customer-left-out"]')).toBeNull();
  act(() => root?.unmount());
  document.body.innerHTML = '';

  const admin = await render(true);
  for (let turn = 0; turn < 50 && !notice(); turn++) await act(() => new Promise((done) => setTimeout(done, 0)));
  await act(async () => notice()?.querySelector('button')?.click());
  expect(admin.onEditWording).toHaveBeenCalledTimes(1);
});
