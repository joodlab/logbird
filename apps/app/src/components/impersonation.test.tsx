// @vitest-environment happy-dom
import type { AuditEvent } from '@logbird/contracts';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventListContext, SupportMarker } from './impersonation';

// A linked marker needs the router: stand in a plain link.
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, params }: { children: unknown; params: { agentId: string } }) => <a href={`/support/${params.agentId}`}>{children as never}</a>,
}));

const event = (impersonator: AuditEvent['impersonator']) =>
  ({
    id: 'evt_1',
    timestamp: '2026-11-05T10:00:00.000Z',
    action: 'booking.cancelled',
    outcome: 'success',
    description: '',
    actor: { id: 'usr_1', name: 'Lina', email: '', type: 'user' },
    impersonator,
    executor: null,
    targets: [],
    changes: [],
    attributes: {},
  }) as unknown as AuditEvent;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('SupportMarker (#409)', () => {
  it('names a support agent sent without an id, with no link to a page that cannot exist', () => {
    act(() =>
      root.render(
        <EventListContext value={{ projectId: 'prj_1' }}>
          <SupportMarker event={event({ id: '', name: 'Sam from support' })} />
        </EventListContext>,
      ),
    );
    expect(container.textContent).toContain('Sam from support');
    expect(container.querySelector('a')).toBeNull();
  });

  it('still links an agent with an id', () => {
    act(() =>
      root.render(
        <EventListContext value={{ projectId: 'prj_1' }}>
          <SupportMarker event={event({ id: 'sup_1', name: 'Sam' })} />
        </EventListContext>,
      ),
    );
    expect(container.querySelector('a')).not.toBeNull();
  });
});
