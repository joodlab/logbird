import { expect, it } from 'vitest';
import { rateChange } from './overview-series';

it('says nothing about a rate when the current period is empty, and "new" only against an empty previous one', () => {
  expect(rateChange(0.143, 7, 0, 0)).toBeNull();
  expect(rateChange(0.143, 7, 0.1, 10)).toBeCloseTo(0.043);
  expect(rateChange(0, 0, 0.5, 10)).toBeUndefined();
  expect(rateChange(0, 0, 0, 0)).toBeUndefined();
});
