import { expect, it } from 'vitest';
import { alertOverview, alertRule } from '@/components/alerts/alert-fixtures';
import { deliveryProblems } from './capture-health';

const channel = { pending: 0, overdueSince: null, lastSucceededAt: null };
const source = { source: 'billing', receivedAt: null, checkedAt: null, staleMinutes: 15, report: null };

it('lists every application that is not delivering or cannot be judged, and none that is fine', () => {
  const problems = deliveryProblems(
    alertOverview({
      capture: [
        { ...source, state: 'ok', unknownReason: null },
        { ...source, source: 'checkout', state: 'unknown', unknownReason: 'missing' },
        { ...source, source: 'ledger', state: 'critical', unknownReason: null },
      ],
    }),
    [],
  );
  expect(problems.map(({ name, detail, severity }) => [name, detail, severity])).toEqual([
    ['checkout', 'No delivery report has arrived', 'warning'],
    ['ledger', 'Events are not being delivered', 'critical'],
  ]);
});

it('lists a channel only when an enabled rule sends to it, and never for lack of recent messages', () => {
  const overview = alertOverview({
    delivery: {
      email: { ...channel, status: 'disabled' },
      webhooks: [
        { ...channel, endpointId: 'used', description: 'Pager', status: 'failing' },
        { ...channel, endpointId: 'quiet', description: null, status: 'unknown' },
        { ...channel, endpointId: 'unused', description: null, status: 'failing' },
      ],
    },
  });
  const rule = alertRule({ channels: { emails: ['user_lina'], webhookEndpointIds: ['used', 'quiet'] } });
  expect(deliveryProblems(overview, [rule]).map(({ key }) => key)).toEqual(['email', 'webhook:used']);
  expect(deliveryProblems(overview, [{ ...rule, enabled: false }])).toEqual([]);
});
