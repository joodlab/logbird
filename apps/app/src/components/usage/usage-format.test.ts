import { expect, it } from 'vitest';
import { dailyEvents, figureText, formatBytes, monthChoices } from './usage-format';

it('never shows an unknown figure as 0, and says when a figure is a minimum or an estimate', () => {
  expect(figureText({ value: null, basis: 'unknown' })).toBe('Not known');
  expect(figureText({ value: 0, basis: 'measured' })).toBe('0');
  expect(figureText({ value: 12_500, basis: 'at_least' })).toBe('At least 12,500');
  expect(figureText({ value: 4_200_000, basis: 'estimated' }, formatBytes)).toBe('About 4.2 MB');
});

it('writes sizes in powers of 1,000', () => {
  expect([0, 999, 1000, 45_600, 9.99e12].map(formatBytes)).toEqual(['0 bytes', '999 bytes', '1.0 KB', '46 KB', '10.0 TB']);
});

it('offers months back to when counting began, at most a year, and always the one shown', () => {
  const now = Date.parse('2026-02-10T00:00:00Z');
  expect(monthChoices(undefined, '2025-12-20T00:00:00.000Z', now)).toEqual(['2026-02', '2026-01', '2025-12']);
  expect(monthChoices(undefined, '2020-01-01T00:00:00.000Z', now)).toHaveLength(12);
  expect(monthChoices(undefined, null, now)).toEqual(['2026-02']);
  expect(monthChoices('2024-05', '2026-01-01T00:00:00.000Z', now)).toEqual(['2026-02', '2026-01', '2024-05']);
});

it('adds projects up per UTC day, and tells a day without events from a day before counting began', () => {
  const figure = { value: 1, basis: 'measured' as const };
  const project = (id: string, days: { day: string; events: number }[]) => ({ id, name: id, events: figure, storage: figure, days });
  const rows = dailyEvents({
    period: { month: '2026-11', from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' },
    meteredSince: '2026-11-03T09:00:00.000Z',
    projects: [project('a', [{ day: '2026-11-04', events: 2 }]), project('b', [{ day: '2026-11-04', events: 3 }])],
  });
  expect(rows).toHaveLength(30);
  expect(rows.slice(0, 5).map((r) => r.events)).toEqual([null, null, 0, 5, 0]);
});
