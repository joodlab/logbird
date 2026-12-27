// @vitest-environment happy-dom
import type { AuditEvent } from '@logbird/contracts';
import { TooltipProvider } from '@logbird/ui/components/ui/tooltip';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { ChangeEvidence } from './change-evidence';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Change = AuditEvent['changes'][number];
const targets = [{ type: 'room', id: '12', name: 'Garden room' }];

it.each<[string, Pick<Change, 'record' | 'commit'>, string]>([
  ['nothing when the source stated nothing', {}, ''],
  ['the name of a listed record', { record: { type: 'room', id: '12', version: '7' } }, 'Garden room'],
  ['type and id for a record that is not a target', { record: { type: 'room', id: '14' } }, 'room 14'],
  ['no mark for a plain commit', { commit: { state: 'committed', id: 'tx' } }, ''],
  ['a mark for a change that was undone', { commit: { state: 'rolled_back' } }, 'Rolled back'],
  ['a mark for an unresolved commit', { record: { type: 'room', id: '14' }, commit: { state: 'unknown' } }, 'room 14Not confirmed'],
])('shows %s', (_, stated, text) => {
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() =>
    root.render(
      <TooltipProvider>
        <ChangeEvidence change={{ field: 'state', before: '', after: 'CLEAN', ...stated }} targets={targets} />
      </TooltipProvider>,
    ),
  );
  expect(host.textContent).toBe(text);
  act(() => root.unmount());
});
