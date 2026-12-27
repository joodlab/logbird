// @vitest-environment happy-dom
import type { AuditEvent } from '@logbird/contracts';
import { TooltipProvider } from '@logbird/ui/components/ui/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const search = vi.fn();
const facets = vi.fn();
vi.mock('@/lib/api/client', async (original) => ({
  ...(await original<typeof import('@/lib/api/client')>()),
  api: { events: { search: (...args: unknown[]) => search(...args), facets: (...args: unknown[]) => facets(...args) } },
}));

// Links need the router; stand in plain ones that carry where they go.
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  Link: ({ children, to, params }: { children: ReactNode; to: string; params?: Record<string, string> }) => (
    <a data-params={JSON.stringify(params ?? {})} href={to}>
      {children}
    </a>
  ),
}));

vi.mock('@/components/explorer/event-sheet', () => ({
  EventSheet: ({ event }: { event: AuditEvent | null }) => (event ? <div data-testid="event-sheet">{event.id}</div> : null),
}));

import { RecordChangeHistory, type RecordChangesState } from './record-change-history';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Change = AuditEvent['changes'][number];
const ROOM = { type: 'room', id: 'rm_12' };
const FOLIO = { type: 'folio', id: 'fol_31' };
const T1 = '2026-12-01T09:00:00.000Z';
const T2 = '2026-12-02T09:00:00.000Z';
const T3 = '2026-12-03T09:00:00.000Z';

// Fictional hotel data.
const change = (field: string, before: string | null, after: string | null, extra: Partial<Change> = {}): Change => ({
  field,
  before: before ?? '',
  after: after ?? '',
  beforeKind: before === null ? 'absent' : 'string',
  afterKind: after === null ? 'absent' : 'string',
  ...extra,
});

function event(id: string, timestamp: string, changes: Change[], patch: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id,
    projectId: 'fictional',
    timestamp,
    receivedAt: timestamp,
    environment: 'production',
    action: 'room.updated',
    category: 'room',
    outcome: 'success',
    severity: 'info',
    description: '',
    actor: null,
    impersonator: null,
    executor: null,
    tenant: { id: 'biz_harbor', name: 'Harbor Hotel' },
    source: null,
    targets: [{ ...ROOM, name: 'Garden room' }],
    changes,
    context: { operationId: '', parentEventId: '', requestId: '', traceId: '', ip: '', userAgent: '' },
    attributes: {},
    conformance: 100,
    schemaVersion: '1',
    sdk: '',
    ...patch,
  };
}

const page = (data: AuditEvent[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
  total: data.length,
  totalExact: true,
  range: { from: '2026-11-01T00:00:00.000Z', to: '2026-12-10T00:00:00.000Z' },
  tookMs: 1,
});

const checkIn = event('evt_checkin', T1, [change('status', 'clean', 'occupied', { record: ROOM }), change('guest_email', null, '[redacted]')]);
// Starts from "vacant", not the "occupied" recorded before it.
const cleaning = event('evt_cleaning', T2, [change('status', 'vacant', 'dirty')], {
  context: { operationId: 'op_77', parentEventId: '', requestId: '', traceId: '', ip: '', userAgent: '' },
});
const billing = event('evt_billing', T3, [change('balance', '0', '120', { record: FOLIO }), change('rate', '100', '120')], {
  targets: [
    { ...ROOM, name: 'Garden room' },
    { ...FOLIO, name: '' },
  ],
});

let root: Root | undefined;
let host: HTMLDivElement;
beforeEach(() => {
  search.mockReset();
  facets.mockReset();
  facets.mockResolvedValue({ values: [{ value: 'biz_harbor', label: 'Harbor Hotel' }], otherCount: 0 });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function renderHistory(initial: RecordChangesState = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Harness = () => {
    const [state, setState] = useState(initial);
    const [query, setQuery] = useState('');
    return (
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <RecordChangeHistory
            baseQuery="record:room:rm_12"
            onChange={(patch) => setState((previous) => ({ ...previous, ...patch }))}
            onQueryChange={setQuery}
            projectId="fictional"
            query={query}
            range="all"
            record={ROOM}
            state={state}
          />
        </TooltipProvider>
      </QueryClientProvider>
    );
  };
  act(() => root?.render(<Harness />));
  await settle();
}

const button = (name: string) =>
  [...host.querySelectorAll('button')].find((el) => el.getAttribute('aria-label') === name || el.textContent?.trim() === name);
const click = async (name: string) => {
  const target = button(name);
  expect(target, name).toBeTruthy();
  act(() => target?.click());
  await settle();
};
/** The cells of a field's row, by the field name. */
const cells = (field: string) => {
  const row = [...host.querySelectorAll('tbody tr')].find((tr) => tr.querySelector('bdi')?.textContent === field);
  return [...(row?.querySelectorAll('td') ?? [])].map((td) => td.textContent ?? '');
};
async function choose(label: string, option: string) {
  const select = [...host.querySelectorAll('label')].find((el) => el.textContent === label)?.parentElement?.querySelector('select');
  const value = [...(select?.options ?? [])].find((el) => el.textContent === option)?.value;
  expect(value, option).toBeDefined();
  act(() => {
    if (select) select.value = value ?? '';
    select?.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle();
}

it('reads only events that carry changes and shows the last value recorded for each field', async () => {
  search.mockResolvedValue(page([billing, cleaning, checkIn]));
  await renderHistory();
  expect(search.mock.calls[0]?.[1]).toMatchObject({ q: 'record:room:rm_12 changes.field:*', limit: 200 });
  expect(cells('status')[1]).toContain('dirty');
  expect(cells('guest_email')[1]).toContain('value redacted');
  // The event names a folio too and the rate change names no record: the value is shown with that doubt.
  expect(cells('rate')[1]).toContain('120');
  expect(cells('rate')[1]).toContain('Record not stated');
  // A change that names another record is never this record's.
  expect(cells('balance')).toEqual([]);
});

it('lists a field’s changes with the gap between them and opens the event', async () => {
  search.mockResolvedValue(page([billing, cleaning, checkIn]));
  await renderHistory();
  await click('Show the changes of status');
  expect(host.textContent).toContain('Gap before this change');
  const operation = [...host.querySelectorAll('a')].find((a) => a.textContent === 'Open operation');
  expect(operation?.getAttribute('data-params')).toBe(JSON.stringify({ projectId: 'fictional', operationId: 'op_77' }));
  const rows = [...host.querySelectorAll('li button')].filter((el) => el.getAttribute('aria-label')?.startsWith('Open the event of'));
  expect(rows).toHaveLength(2);
  act(() => (rows[0] as HTMLButtonElement).click());
  await settle();
  expect(host.querySelector('[data-testid="event-sheet"]')?.textContent).toBe('evt_cleaning');
});

it('compares with an earlier moment and keeps fields without a change behind a button', async () => {
  search.mockResolvedValue(page([billing, cleaning, checkIn]));
  await renderHistory();
  const before = [...host.querySelectorAll('select')][1]?.options[2]?.textContent ?? '';
  expect(before.startsWith('Before ')).toBe(true);
  await choose('Compare with', before);
  // Since just before the cleaning: status went from occupied to dirty, the rate changed, the email did not.
  expect(cells('status')[1]).toContain('occupied');
  expect(cells('status')[2]).toContain('dirty');
  expect(cells('status')[3]).toBe('1 change');
  expect(cells('guest_email')).toEqual([]);
  await click('Show 1 field without a change');
  expect(cells('guest_email')[3]).toBe('0 changes');
});

it('does not combine a known tenant with events that have no tenant', async () => {
  search.mockResolvedValue(page([{ ...cleaning, tenant: null }, checkIn]));
  await renderHistory();
  expect(host.querySelector('table')).toBeNull();
  expect(host.textContent).toContain('Some events have no tenant');
  search.mockResolvedValue(page([checkIn]));
  await click('Harbor Hotel');
  expect(search.mock.calls.at(-1)?.[1].q).toContain('tenant:biz_harbor');
  expect(cells('status')[1]).toContain('occupied');
});

it('keeps changes visible when the project sends no tenant for any event', async () => {
  search.mockResolvedValue(
    page([
      { ...cleaning, tenant: null },
      { ...checkIn, tenant: null },
    ]),
  );
  await renderHistory();
  expect(cells('status')[1]).toContain('dirty');
});

it('shows no values while the record ID spans two environments, and reads the chosen one', async () => {
  search.mockResolvedValue(page([cleaning, { ...checkIn, environment: 'staging' }]));
  await renderHistory();
  expect(host.querySelector('table')).toBeNull();
  expect(host.textContent).toContain('This record ID appears in more than one environment.');
  search.mockResolvedValue(page([cleaning]));
  await click('production');
  expect(search.mock.calls.at(-1)?.[1]).toMatchObject({ q: 'record:room:rm_12 env:production changes.field:*' });
  expect(cells('status')[1]).toContain('dirty');
});

it('says where the loaded history stops and loads older changes over the same window', async () => {
  search.mockResolvedValueOnce(page([billing, cleaning], 'cursor_2')).mockResolvedValueOnce(page([checkIn]));
  await renderHistory();
  expect(host.textContent).toContain('are not loaded.');
  expect(cells('guest_email')).toEqual([]);
  await click('Load older changes');
  expect(search.mock.calls[1]?.[1]).toMatchObject({ cursor: 'cursor_2', from: '2026-11-01T00:00:00.000Z', to: '2026-12-10T00:00:00.000Z' });
  expect(cells('guest_email')[1]).toContain('value redacted');
  expect(host.textContent).not.toContain('are not loaded.');
});

it('says so when no event of the record carries changes', async () => {
  search.mockResolvedValue(page([]));
  await renderHistory();
  expect(host.textContent).toContain('No changes recorded');
  expect([...host.querySelectorAll('a')].some((a) => a.textContent === 'How to send changes')).toBe(true);
});
