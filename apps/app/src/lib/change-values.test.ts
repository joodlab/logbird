import { expect, it } from 'vitest';
import { isHiddenValue } from './change-values';

it('recognises redacted and partly masked values, whatever text surrounds them', () => {
  for (const text of ['[redacted]', 'token [redacted] rotated', '****1111', 'l***@***.com', '***.***.***.7']) {
    expect(isHiddenValue(text), text).toBe(true);
    expect(isHiddenValue(text, 'string'), text).toBe(true);
  }
  expect(isHiddenValue('{"card":"****1111"}', 'json')).toBe(true);
});

it('leaves ordinary values alone', () => {
  for (const text of ['', 'approved', '***', '2 * 3', 'a****']) expect(isHiddenValue(text), text).toBe(false);
  expect(isHiddenValue('10', 'number')).toBe(false);
});
