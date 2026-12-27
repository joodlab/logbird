import { expect, it } from 'vitest';
import { alertCondition, createAlertRuleSchema, updateAlertRuleSchema } from './alerts';

const valid = (input: object) => createAlertRuleSchema.safeParse({ name: 'Failed sign-ins', ...input });
const paths = (input: object) => valid(input).error?.issues.map(({ path }) => path.join('.')) ?? [];

it('requires the settings of a kind and refuses those of another', () => {
  expect(valid({ kind: 'match', q: 'action:auth.failed' }).success).toBe(true);
  expect(paths({ kind: 'threshold' })).toEqual(['windowMinutes', 'comparator', 'value']);
  expect(paths({ kind: 'silence', silenceMinutes: 5, factor: 3 })).toEqual(['factor']);
  expect(paths({ kind: 'capture_health', captureSource: 'orders', q: 'action:x' })).toEqual(['q']);
  expect(paths({ kind: 'threshold', windowMinutes: 5, comparator: '<', value: 1, groupBy: 'actor' })).toEqual(['groupBy']);
  expect(paths({ kind: 'spike', windowMinutes: 361 })).toEqual(['windowMinutes']);
  expect(paths({ kind: 'spike', windowMinutes: 60, baselineMinutes: 119 })).toEqual(['baselineMinutes']);
});

it('stores only the settings of the kind, with their defaults', () => {
  expect(alertCondition('spike', { windowMinutes: 10, factor: 5 })).toEqual({ windowMinutes: 10, baselineMinutes: 1440, factor: 5, minCount: 10 });
  expect(alertCondition('match', { windowMinutes: 10 })).toEqual({ quietMinutes: 15 });
});

it('refuses an empty edit, unknown fields and a change of kind', () => {
  for (const input of [{}, { kind: 'match' }, { projectId: 'other' }]) expect(updateAlertRuleSchema.safeParse(input).success).toBe(false);
});
