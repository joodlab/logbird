// @vitest-environment happy-dom
import type { AuditEvent } from '@logbird/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

// One tenant: the bar shows only while a field chip is left.
vi.mock('@/lib/api/queries', () => ({
  facetQuery: () => ({ queryKey: ['qa-facet'], queryFn: async () => ({ values: [{ value: 'biz_qa_1', label: 'QA Tenant' }], otherCount: 0 }) }),
}));

import { RecordHistoryFilters } from './record-history-filters';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

function renderHistory(initial: string) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Harness = () => {
    const [query, setQuery] = useState(initial);
    return (
      <QueryClientProvider client={client}>
        <RecordHistoryFilters
          baseQuery="record.id:qa_1"
          focusFallback={() => document.getElementById('qa-row')}
          live={false}
          onChange={setQuery}
          projectId="qa-project"
          query={query}
          rows={[] as AuditEvent[]}
        />
        <button id="qa-row" type="button">
          Row
        </button>
      </QueryClientProvider>
    );
  };
  act(() => root?.render(<Harness />));
  const chip = (field: string) => document.querySelector<HTMLButtonElement>(`[aria-label="Remove field filter for ${field}"]`);
  return { chip };
}

it('moves focus to the chip now in the removed chip’s place (#407)', () => {
  const { chip } = renderHistory('changes.field:status changes.field:email');
  chip('status')?.focus();
  act(() => chip('status')?.click());
  expect(chip('status')).toBeNull();
  expect(document.activeElement).toBe(chip('email'));
});

it('hands focus to the fallback when the last chip is removed and the bar unmounts (#407)', () => {
  const { chip } = renderHistory('changes.field:status');
  chip('status')?.focus();
  act(() => chip('status')?.click());
  expect(document.querySelector('[data-field-chip]')).toBeNull();
  expect(document.activeElement?.id).toBe('qa-row');
});

it('leaves focus alone when the chip was activated without focus (a pointer click that did not focus it)', () => {
  const { chip } = renderHistory('changes.field:status');
  act(() => chip('status')?.click());
  expect(document.activeElement).toBe(document.body);
});
