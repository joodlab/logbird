// @vitest-environment happy-dom
import type { HistogramResponse } from '@logbird/contracts';
import { act, cloneElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { OutcomeAreaChart } from './outcome-area-chart';
import { isIsolated, toSeries } from './outcome-series';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The page has no layout here, so the chart is given its size.
vi.mock('recharts', async (original) => ({
  ...(await original<typeof import('recharts')>()),
  ResponsiveContainer: ({ children }: { children: ReactElement<{ width: number; height: number }> }) =>
    cloneElement(children, { width: 600, height: 240 }),
}));

const histogram = (failures: number[]): HistogramResponse => ({
  interval: 60,
  buckets: failures.map((failure, i) => ({
    ts: new Date(Date.parse('2026-12-01T10:00:00Z') + i * 60_000).toISOString(),
    total: failure,
    byOutcome: { failure },
  })),
});

it('counts a point as isolated only with nothing on either side', () => {
  const rows = toSeries(histogram([1, 0, 2, 2, 0, 3]));
  expect(rows.map((_, i) => isIsolated(rows, i, 'failure'))).toEqual([true, false, false, false, false, true]);
  const single = toSeries(histogram([4]));
  expect(isIsolated(single, 0, 'failure')).toBe(true);
  expect(isIsolated(single, 0, 'success')).toBe(false);
});

it('marks each isolated point, which an area alone would not show', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const marks = (failures: number[]) => {
    act(() => root.render(<OutcomeAreaChart data={histogram(failures)} />));
    return host.querySelectorAll('rect[data-outcome="failure"]').length;
  };
  try {
    expect(marks([0, 0, 5, 0, 0])).toBe(1);
    expect(marks([0, 5, 5, 0, 0])).toBe(0);
    expect(marks([5])).toBe(1);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
