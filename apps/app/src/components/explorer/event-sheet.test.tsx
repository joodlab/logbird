// @vitest-environment happy-dom
import type { AuditEvent } from '@logbird/contracts';
import { TooltipProvider } from '@logbird/ui/components/ui/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeFilter, EventSheet } from './event-sheet';

vi.mock(import('@tanstack/react-router'), async (original) => ({
  ...(await original()),
  useRouter: () => ({ buildLocation: () => ({ href: '/shared' }) }) as never,
  Link: (({ to, search, children, className }: { to: string; search?: unknown; children: ReactNode; className?: string }) => (
    <a className={className} data-search={typeof search === 'object' ? JSON.stringify(search) : undefined} href={to}>
      {children}
    </a>
  )) as never,
}));
vi.mock('@/lib/api/client', () => ({
  langParam: () => undefined,
  api: { events: { get: () => new Promise(() => undefined) } },
}));

type Change = AuditEvent['changes'][number];
const change = (field: string, before: string, after: string, kinds: Partial<Change> = {}) =>
  ({ field, before, after, beforeKind: 'string', afterKind: 'string', ...kinds }) as Change;

describe('changeFilter', () => {
  it('finds the same value change when both sides can be searched', () => {
    expect(changeFilter(change('status', 'approved', 'rejected'))).toEqual({
      term: 'change.before:"status:approved" AND change.after:"status:rejected"',
      label: 'Show events where status changed from approved to rejected',
    });
  });

  it.each([
    ['a hidden value', change('card', '****1111', '****2222')],
    ['a side that was not set', change('card', '', 'visa', { beforeKind: 'absent' })],
    ['a value too long for a filter', change('card', 'x'.repeat(201), 'visa')],
  ])('finds any change of the field for %s', (_, item) => {
    expect(changeFilter(item)).toEqual({ term: 'changes.field:card', label: 'Show events that changed card' });
  });

  it('has nothing to find without a field name', () => {
    expect(changeFilter(change('', 'a', 'b'))).toBeNull();
  });
});

describe('EventSheet', () => {
  const event = {
    id: '123',
    timestamp: '2026-11-20T10:00:00.000Z',
    receivedAt: '2026-11-20T10:00:01.000Z',
    action: 'invoice.rejected',
    description: 'Invoice rejected',
    outcome: 'success',
    severity: 'info',
    environment: 'production',
    source: 'billing',
    actor: { id: 'usr_1', type: 'user', name: 'Lina Haddad', email: '' },
    executor: null,
    impersonator: null,
    tenant: { id: 'ten_1', name: 'Fictional Hotels' },
    targets: [{ type: 'invoice', id: '42', name: 'Invoice 42' }],
    changes: Array.from({ length: 12 }, (_, i) => change(`field_${i}`, 'a', 'b')),
    attributes: {},
    context: { operationId: '', parentEventId: '', requestId: '', traceId: '', ip: '', userAgent: '' },
    conformance: 80,
    sdk: 'node',
    schemaVersion: 1,
  } as unknown as AuditEvent;

  let host: HTMLElement;
  let root: Root;
  const client = new QueryClient();
  const show = (props: Partial<Parameters<typeof EventSheet>[0]> = {}) =>
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <EventSheet event={event} onOpenChange={vi.fn()} open projectId="fictional" {...props} />
          </TooltipProvider>
        </QueryClientProvider>,
      ),
    );
  const caseLink = () => [...document.querySelectorAll('a')].find((link) => link.textContent === 'Open case');

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  it('links an event of a tenant to a new case about it', () => {
    show();
    expect(caseLink()?.getAttribute('href')).toBe('/p/$projectId/cases');
    expect(caseLink()?.dataset.search).toBe('{"eventId":"123"}');
  });

  it('has no case link without a tenant, for workspace activity, or outside a project', () => {
    show({ event: { ...event, tenant: null } as AuditEvent });
    expect(caseLink()).toBeUndefined();
    show({ fetchDetail: false });
    expect(caseLink()).toBeUndefined();
    show({ projectId: undefined });
    expect(caseLink()).toBeUndefined();
  });

  it('cuts a long change list, and starts the next event cut again', () => {
    show();
    const rows = () => document.querySelectorAll('tbody tr').length;
    expect(rows()).toBe(10);
    const more = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Show 2 more');
    act(() => more?.click());
    expect(rows()).toBe(12);
    show({ event: { ...event, id: '124' } as AuditEvent });
    expect(rows()).toBe(10);
  });

  it('filters by the exact change, never by a hidden value', () => {
    const onFilter = vi.fn();
    show({ onFilter, event: { ...event, changes: [change('status', 'a', 'b'), change('card', '****1111', '****2222')] } as AuditEvent });
    const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    act(() => button('Show events where status changed from a to b')?.click());
    expect(onFilter).toHaveBeenCalledExactlyOnceWith('change.before:"status:a" AND change.after:"status:b"');
    expect(button('Show events where status became b')).not.toBeNull();
    expect(button('Show events that changed card')).not.toBeNull();
    expect(document.querySelectorAll('button[aria-label^="Show events where card"]')).toHaveLength(0);
  });
});
