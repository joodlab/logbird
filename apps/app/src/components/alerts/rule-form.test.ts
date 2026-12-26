import { ALERT_RULE_KINDS } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import { ApiRequestError } from '@/lib/api/errors';
import { alertRule } from './alert-fixtures';
import {
  createBody,
  formFrom,
  previewQuery,
  previewText,
  type RuleForm,
  restartsRule,
  serverFieldErrors,
  updateBody,
  validateRule,
} from './rule-form';

const form = (over: Partial<RuleForm> = {}): RuleForm => ({ ...formFrom(null, ['user_lina']), name: 'Failed sign-ins', ...over });

describe('a new rule', () => {
  it.each(ALERT_RULE_KINDS)('%s: the defaults make a body the contract accepts', (kind) => {
    const filled = form({ kind, captureSource: 'billing' });
    expect(validateRule(filled)).toEqual({});
    expect(createBody(filled)).toMatchObject({ kind, name: 'Failed sign-ins', channels: { emails: ['user_lina'], webhookEndpointIds: [] } });
  });

  it('leaves out what the chosen kind or comparison does not use', () => {
    expect(createBody(form({ kind: 'capture_health', captureSource: 'billing', q: 'outcome:failure' })).q).toBe('');
    expect(createBody(form({ kind: 'threshold', comparator: '<', groupBy: 'actor' })).groupBy).toBeNull();
    expect(createBody(form({ kind: 'match' }))).not.toHaveProperty('windowMinutes');
  });

  it('rejects empty, fractional and out-of-range values beside their field', () => {
    expect(Object.keys(validateRule(form({ name: ' ', kind: 'threshold', value: '', windowMinutes: '1.5' }))).sort()).toEqual([
      'name',
      'value',
      'windowMinutes',
    ]);
    expect(validateRule(form({ kind: 'spike', factor: '2.5' }))).toEqual({});
    expect(validateRule(form({ kind: 'spike', windowMinutes: '361' })).windowMinutes).toBe('Enter a whole number from 1 to 360.');
    expect(validateRule(form({ kind: 'spike', windowMinutes: '60', baselineMinutes: '100' })).baselineMinutes).toContain('120 minutes');
    // Another kind's field is not on screen, so it cannot block saving.
    expect(validateRule(form({ kind: 'match', windowMinutes: 'x' }))).toEqual({});
  });
});

describe('an edited rule', () => {
  const rule = alertRule();
  it('sends only what changed', () => {
    expect(updateBody(rule, formFrom(rule))).toBeNull();
    expect(updateBody(rule, { ...formFrom(rule), name: 'Sign-in failures' })).toEqual({ name: 'Sign-in failures' });
    expect(updateBody(rule, { ...formFrom(rule), value: '9' })).toEqual({ value: 9 });
  });
  it('knows which changes close open alerts', () => {
    expect(restartsRule(null)).toBe(false);
    expect(restartsRule({ name: 'x', description: null, cooldownMinutes: 5, channels: rule.channels })).toBe(false);
    expect(restartsRule({ q: '' })).toBe(true);
    expect(restartsRule({ value: 9 })).toBe(true);
  });
});

it('puts a server error beside the field it is about', () => {
  const error = (code: string, details?: unknown) => new ApiRequestError(422, code, 'Rejected', details);
  expect(serverFieldErrors(error('alert_recipient_invalid'), form())).toHaveProperty('emails');
  expect(serverFieldErrors(error('alert_channel_scoped'), form())).toHaveProperty('webhookEndpointIds');
  expect(serverFieldErrors(error('validation_error', [{ path: ['value'], message: 'Too big' }]), form())).toEqual({ value: 'Too big' });
  expect(serverFieldErrors(error('alert_limit_reached'), form())).toEqual({});
});

describe('the count shown while editing', () => {
  it('asks only for what can be counted', () => {
    expect(previewQuery(form({ kind: 'capture_health' }))).toBeNull();
    expect(previewQuery(form({ kind: 'threshold', windowMinutes: '' }))).toBeNull();
    // A missing name or limit does not stop the count.
    expect(previewQuery(form({ kind: 'threshold', name: '', value: '', groupBy: 'actor' }))).toEqual({
      kind: 'threshold',
      q: '',
      windowMinutes: 10,
      groupBy: 'actor',
    });
  });
  it('reads as a sentence', () => {
    const result = { value: 1, expected: null, groups: [], evaluatedThrough: '2026-12-01T10:00:00.000Z' };
    expect(previewText({ kind: 'match', windowMinutes: 1440 }, result)).toBe('1 event matched in the last 24 hours.');
    expect(previewText({ kind: 'spike', windowMinutes: 60 }, { ...result, value: 12, expected: 3.6 })).toBe(
      '12 events matched in the last hour, usually about 4.',
    );
    expect(previewText({ kind: 'threshold', windowMinutes: 10, groupBy: 'actor' }, { ...result, groups: [{ key: 'user_lina', count: 4 }] })).toBe(
      'The highest is user_lina with 4 events in the last 10 minutes.',
    );
    expect(previewText({ kind: 'silence' }, { ...result, value: null })).toBe('No events matched in the last 24 hours.');
    expect(previewText({ kind: 'silence' }, { ...result, value: 0 })).toBe('An event matched less than a minute ago.');
  });
});
