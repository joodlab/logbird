// @vitest-environment happy-dom
import type { CaseDetail, InternalSummary } from '@logbird/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiRequestError } from '@/lib/api/errors';

const { internalSummary, evidence, toastError } = vi.hoisted(() => ({
  internalSummary: vi.fn(),
  evidence: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock('@/lib/api/client', () => ({ api: { cases: { internalSummary, evidence } } }));
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params, search }: { children?: ReactNode; to: string; params: { projectId: string }; search?: Record<string, string> }) => (
    <a href={`${to.replace('$projectId', params.projectId)}?${new URLSearchParams(search)}`}>{children}</a>
  ),
}));

import { CaseEvidence } from './case-evidence';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;

const record = { type: 'booking', id: 'bk_1001' };
const detail = (fields: Partial<CaseDetail> = {}) =>
  ({
    id: 'case_1',
    title: 'Booking moved without notice',
    status: 'open',
    revision: 7,
    evidence: [
      { eventId: 'evt_kept', forCustomer: false, addedAt: '2026-12-20T09:00:00.000Z', addedBy: null },
      { eventId: 'evt_gone', forCustomer: true, addedAt: '2026-12-20T09:00:00.000Z', addedBy: null },
    ],
    permissions: { edit: true, manage: false },
    ...fields,
  }) as CaseDetail;
const summary: InternalSummary = {
  audience: 'internal',
  generatedAt: '2026-12-27T10:00:00.000Z',
  facts: [
    {
      eventId: 'evt_kept',
      at: '2026-12-19T08:00:00.000Z',
      receivedAt: '2026-12-19T08:00:01.000Z',
      action: 'booking.update',
      outcome: 'success',
      actor: { type: 'user', id: 'usr_1', name: 'Maya Ito' },
      onBehalfBy: null,
      executor: null,
      records: [record],
      changes: [{ field: 'status', before: { state: 'value', text: 'confirmed' }, after: { state: 'hidden' }, record, settlement: 'unknown' }],
      settlement: 'unknown',
      operationId: null,
      causedBy: null,
    },
  ],
  gaps: [
    { code: 'value_hidden', text: 'A value was hidden before it reached Logbird.', eventIds: ['evt_kept'] },
    { code: 'commit_not_stated', text: 'No commit statement: recorded, but not confirmed that it took effect.', eventIds: ['evt_kept'] },
    { code: 'evidence_unavailable', text: 'Not stored any more, or outside this case.', eventIds: ['evt_gone'] },
  ],
  history: { retentionDays: 90, oldestEventAt: null },
};

async function render(shown: CaseDetail, eventId?: string) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const onEventAdded = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <CaseEvidence detail={shown} eventId={eventId} onEventAdded={onEventAdded} projectId="prj" />
      </QueryClientProvider>,
    ),
  );
  // The summary is read after the first paint.
  await act(() => new Promise((done) => setTimeout(done, 0)));
  return { host, onEventAdded };
}
const button = (host: HTMLElement, label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);

beforeEach(() => {
  internalSummary.mockImplementation(async () => summary);
  evidence.mockImplementation(async () => detail());
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

it('shows a readable event with its values named and what it leaves open', async () => {
  const { host } = await render(detail());
  const row = host.querySelector('[data-testid="evidence-row"]');
  expect(row?.textContent).toContain('Maya Ito');
  expect(row?.textContent).toContain('confirmed');
  expect(row?.textContent).toContain('Hidden');
  // Said once, in plain words: the unconfirmed event carries no second "Not confirmed" marker.
  expect([...(row?.querySelectorAll('[data-testid="case-gaps"] li') ?? [])].map((line) => line.textContent)).toEqual([
    'A value was hidden before it reached Logbird.',
    'The application did not confirm that this took effect.',
  ]);
  expect(row?.textContent).not.toContain('Not confirmed');
  expect(row?.textContent).not.toContain('commit statement');
});

it('says an event can no longer be read, shows only its id, and still lets it be removed', async () => {
  const { host } = await render(detail());
  const gone = host.querySelector('[data-testid="evidence-unreadable"]');
  expect(gone?.textContent).toContain('evt_gone');
  expect(gone?.textContent).toContain('Not stored any more, or outside this case.');
  expect(gone?.textContent).not.toContain('booking');
  const remove = [...(gone?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Remove');
  await act(async () => remove?.click());
  expect(evidence).toHaveBeenCalledWith('prj', 'case_1', { set: undefined, remove: ['evt_gone'], revision: 7 });
});

it.each([
  ['someone who may only view the case', detail({ permissions: { edit: false, manage: false } })],
  ['a resolved case', detail({ status: 'resolved' })],
])('offers no change to %s', async (_who, shown) => {
  const { host } = await render(shown);
  expect(host.querySelector('[data-testid="evidence-row"]')).not.toBeNull();
  expect(host.querySelector('form')).toBeNull();
  expect(host.querySelector('[data-slot="checkbox"]')).toBeNull();
  expect(button(host, 'Remove')).toBeUndefined();
});

it('starts with the event the Explorer sent, adds it with the loaded revision, then drops it from the URL', async () => {
  const { host, onEventAdded } = await render(detail(), 'evt_new');
  const input = host.querySelector<HTMLInputElement>('form input');
  expect(input?.value).toBe('evt_new');
  await act(async () => host.querySelector('form')?.requestSubmit());
  expect(evidence).toHaveBeenCalledWith('prj', 'case_1', { set: [{ eventId: 'evt_new' }], remove: undefined, revision: 7 });
  expect(onEventAdded).toHaveBeenCalledTimes(1);
});

it('explains an event the case cannot hold, and keeps it in the URL', async () => {
  evidence.mockImplementationOnce(async () => {
    throw new ApiRequestError(422, 'evidence_unavailable', 'evidence unavailable', { eventIds: ['evt_other_tenant'] });
  });
  const { host, onEventAdded } = await render(detail(), 'evt_other_tenant');
  await act(async () => host.querySelector('form')?.requestSubmit());
  expect(toastError).toHaveBeenCalledWith('Could not change the evidence', {
    description: 'This event cannot be read in this case. It may be past retention, belong to another tenant or environment, or not exist.',
  });
  expect(onEventAdded).not.toHaveBeenCalled();
});

it('refuses an event that is already in the case before asking the server', async () => {
  const { host } = await render(detail(), 'evt_kept');
  expect(host.querySelector('form [role="alert"]')?.textContent).toBe('This event is already in the case.');
  await act(async () => host.querySelector('form')?.requestSubmit());
  expect(evidence).not.toHaveBeenCalled();
});
