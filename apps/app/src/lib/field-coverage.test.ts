import { expect, it } from 'vitest';
import { coverageLabel, fieldCoverage } from './field-coverage';

it('keeps rare values and near-complete coverage distinct from none and all', () => {
  expect([0, 1 / 18000, 0.001, 0.999, 17999 / 18000, 1, 1.01].map(coverageLabel)).toEqual(['0%', '<0.1%', '0.1%', '99.9%', '>99.9%', '100%', '100%']);
});

const field = (key: string, coverage: number) => ({ key, coverage, kind: 'core' as const, lastSeen: null, samples: [], distinctApprox: 0 });
const legacy = { avgConformance: 70, data: [field('timestamp', 1), field('occurredAt', 1), field('operation', 0.6), field('request', 0.4)] };

it('uses the union measured on the server and keeps zero payload coverage distinct from an unavailable measurement', () => {
  const measured = { ...legacy, eventCount: 10, operationOrRequestCoverage: 0.8 };
  const { shares, lowerBound } = fieldCoverage({ ...measured, data: [...legacy.data.slice(2), field('occurredAt', 0)] });
  expect(shares.get('context.operationId')).toBe(0.8);
  expect(lowerBound).toBe(false);
  expect(shares.get('occurredAt')).toBe(0);
  expect(fieldCoverage({ ...measured, data: legacy.data.slice(2) }).shares.has('occurredAt')).toBe(false);
});

it('does not pass off a legacy receive time as a supplied time or add overlapping shares', () => {
  const { rows, shares, lowerBound } = fieldCoverage(legacy);
  expect(rows.map((row) => row.key)).toEqual(['timestamp', 'operation', 'request']);
  expect(shares.get('context.operationId')).toBe(0.6);
  expect(lowerBound).toBe(true);
});

it('shows no recommendations as failed while waiting or when the selected range is empty', () => {
  expect(fieldCoverage(undefined).shares.size).toBe(0);
  expect(fieldCoverage({ ...legacy, eventCount: 0, operationOrRequestCoverage: 0 }).shares.size).toBe(0);
});
