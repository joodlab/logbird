import { expect, it } from 'vitest';
import { alertIncident, alertRule } from './alert-fixtures';
import { conditionText, evidenceSearch, incidentText, notSentText, ruleNotices } from './alert-text';

it('says what each kind of rule waits for', () => {
  expect(conditionText(alertRule({ kind: 'match' }))).toBe('Any matching event');
  expect(conditionText(alertRule({ groupBy: 'ip', windowMinutes: 60 }))).toBe('More than 5 events in 1 hour for one IP address');
  expect(conditionText(alertRule({ comparator: '<', value: 1 }))).toBe('Fewer than 1 event in 10 minutes');
  expect(conditionText(alertRule({ kind: 'spike', factor: 2.5 }))).toBe('At least 2.5 times the usual events in 10 minutes');
  expect(conditionText(alertRule({ kind: 'silence', silenceMinutes: 90 }))).toBe('No events for 90 minutes');
  expect(conditionText(alertRule({ kind: 'capture_health', captureSource: 'billing', captureSeverity: 'critical' }))).toBe(
    'Critical delivery problem in billing',
  );
});

it('reports the peak of a high count and the count itself of a low one', () => {
  expect(incidentText(alertIncident())).toBe('Reached 9 events');
  expect(incidentText(alertIncident(), true)).toBe('Only 7 events');
  // Once resolved the last count is back within the limit, so the count that opened it is the one to show.
  expect(incidentText(alertIncident({ resolvedAt: '2026-12-01T09:30:00.000Z', openValue: 2, lastValue: 40 }), true)).toBe('Only 2 events');
});

it('names every reason a rule may stay silent, and only "off" for a rule that is off', () => {
  const now = Date.parse('2026-12-01T10:00:00Z');
  const rule = alertRule({
    state: 'evaluation_delayed',
    evaluationError: 'query_invalid',
    channelError: 'webhook_missing',
    mutedUntil: '2026-12-01T11:00:00Z',
  });
  expect(ruleNotices(rule, now).map(({ key }) => key)).toEqual(['unchecked', 'channel', 'muted']);
  expect(ruleNotices({ ...rule, state: 'disabled', enabled: false }, now).map(({ key }) => key)).toEqual(['disabled']);
  expect(ruleNotices(alertRule({ mutedUntil: '2026-12-01T09:00:00Z' }), now)).toEqual([]);
});

it('explains an alert that was not sent, unless the rule sends to no one', () => {
  const incident = alertIncident({ suppressedReason: 'no_channel' });
  expect(notSentText(incident, alertRule())).toBe('Not sent because no recipient could receive it');
  expect(notSentText(incident, alertRule({ channels: { emails: [], webhookEndpointIds: [] } }))).toBeNull();
});

it('opens the events of an alert inside the app, and nothing for a delivery problem', () => {
  const url = (search: string) => ({ evidenceUrl: `https://logbird.example.test/p/demo/events?${search}` });
  expect(evidenceSearch(url('q=outcome%3Afailure&range=abs'))).toEqual({ q: 'outcome:failure', range: 'abs' });
  // The server JSON-encodes a query that would otherwise read as a number.
  expect(evidenceSearch(url('q=%22404%22'))).toEqual({ q: '404', range: undefined });
  expect(evidenceSearch(url('q=404'))).toEqual({ q: '404', range: undefined });
  expect(evidenceSearch({ evidenceUrl: 'https://logbird.example.test/p/demo' })).toBeNull();
  expect(evidenceSearch({ evidenceUrl: 'not a url' })).toBeNull();
});
