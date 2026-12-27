import { idsOf, moneyOf, nameOf } from '../answers';
import type { PilotScenario, PilotStep } from '../types';

export const hospitalityPilot: PilotScenario = {
  id: 'hospitality',
  title: 'Hospitality',
  question: 'Why was a guest charged after cancelling, and was it corrected?',
  focusTenant: 'prop_dune',
  tenants: { prop_dune: 'Dune House', prop_reef: 'Reef House' },
  people: {
    // Opaque ids only, as for CRM contacts.
    gst_20: { type: 'guest' },
    gst_31: { type: 'guest' },
    usr_pia: { type: 'user', name: 'Pia Lind', email: 'pia@dune.example' },
    usr_quin: { type: 'user', name: 'Quin Abel', email: 'quin@dune.example' },
    system: { type: 'system', name: 'Night audit' },
  },
  steps: (at): PilotStep[] => [
    {
      operation: 'A',
      action: 'booking.cancelled',
      actor: 'gst_20',
      executor: 'api',
      tenant: 'prop_dune',
      targets: ['booking:bk_1042'],
      description: 'A guest cancelled a booking',
      changes: [{ field: 'status', before: 'confirmed', after: 'cancelled' }],
      withheld: ['guestName', 'specialRequests'],
    },
    {
      operation: 'A',
      action: 'payment.refund',
      outcome: 'failure',
      actor: 'gst_20',
      executor: 'refunds#1',
      tenant: 'prop_dune',
      targets: ['booking:bk_1042', 'payment:pay_77'],
      parent: 1,
      description: 'Refunding the booking failed',
      evidence: { code: 'provider_declined', amount: '180.00', currency: 'USD' },
      withheld: ['cardNumber'],
    },
    {
      operation: 'A',
      action: 'payment.refund',
      actor: 'gst_20',
      executor: 'refunds#2',
      tenant: 'prop_dune',
      targets: ['booking:bk_1042', 'payment:pay_77'],
      parent: 1,
      description: 'The booking was refunded',
      evidence: { amount: '180.00', currency: 'USD' },
      withheld: ['cardNumber'],
    },
    {
      operation: 'A',
      action: 'channel.availability.push',
      outcome: 'failure',
      actor: 'gst_20',
      executor: 'channel-sync#1',
      tenant: 'prop_dune',
      targets: ['booking:bk_1042', 'channel:ota_a'],
      parent: 1,
      description: 'Releasing the room on a channel failed',
      evidence: { code: 'timeout' },
      withheld: ['channelCredential'],
    },
    {
      operation: 'A',
      action: 'channel.availability.push',
      actor: 'gst_20',
      executor: 'channel-sync#2',
      tenant: 'prop_dune',
      targets: ['booking:bk_1042', 'channel:ota_a'],
      parent: 1,
      description: 'The room was released on a channel',
      evidence: { roomReleased: true },
      withheld: ['channelCredential'],
    },
    {
      operation: 'B',
      action: 'rate.override',
      outcome: 'denied',
      actor: 'usr_pia',
      executor: 'api',
      tenant: 'prop_dune',
      targets: ['rate_plan:rp_3'],
      description: 'Pia Lind was refused a rate change',
      evidence: { requiredRole: 'manager' },
    },
    {
      operation: 'C',
      action: 'rate.override',
      actor: 'usr_quin',
      executor: 'api',
      tenant: 'prop_dune',
      targets: ['rate_plan:rp_3'],
      description: 'Quin Abel changed a rate',
      changes: [{ field: 'nightlyRate', before: '120.00', after: '95.00' }],
      evidence: { currency: 'USD' },
    },
    {
      operation: 'D',
      action: 'booking.no_show_fee.charged',
      actor: 'system',
      executor: 'night-audit#1',
      tenant: 'prop_dune',
      targets: ['booking:bk_1042', 'payment:pay_78'],
      description: 'The night audit charged a no-show fee',
      // The job began before the guest cancelled, and kept the status it read then.
      evidence: { ruleVersion: 'no-show-4', statusRead: 'confirmed', statusReadAt: at(-9), amount: '60.00', currency: 'USD' },
      withheld: ['cardNumber'],
    },
    {
      operation: 'D',
      action: 'payment.refund',
      actor: 'usr_quin',
      executor: 'refunds#1',
      tenant: 'prop_dune',
      targets: ['booking:bk_1042', 'payment:pay_78'],
      parent: 8,
      description: 'Quin Abel refunded the no-show fee',
      evidence: { reasonCode: 'charged_in_error', amount: '60.00', currency: 'USD' },
      withheld: ['cardNumber'],
    },
    {
      operation: 'E',
      action: 'booking.cancelled',
      actor: 'gst_31',
      executor: 'api',
      tenant: 'prop_reef',
      targets: ['booking:bk_1042'],
      description: 'A guest cancelled a booking',
      withheld: ['guestName'],
    },
  ],
  viewers: [
    {
      id: 'manager',
      userId: 'usr_quin',
      role: 'customer_admin',
      label: 'Dune manager',
      scope: { tenantId: 'prop_dune' },
      canExport: true,
      sees: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    },
    {
      id: 'front-desk',
      userId: 'usr_pia',
      role: 'customer_admin',
      label: 'Dune front desk, bookings only',
      scope: { tenantId: 'prop_dune', actionPrefixes: ['booking.', 'channel.'] },
      canExport: false,
      sees: [1, 4, 5, 8],
    },
    {
      id: 'finance',
      userId: 'usr_tess',
      role: 'customer_admin',
      label: 'Dune finance, payments only',
      scope: { tenantId: 'prop_dune', actionPrefixes: ['payment.', 'booking.no_show_fee.'] },
      canExport: true,
      sees: [2, 3, 8, 9],
    },
    {
      id: 'neighbor',
      userId: 'usr_uma',
      role: 'customer_admin',
      label: 'Reef manager',
      scope: { tenantId: 'prop_reef' },
      canExport: false,
      sees: [10],
    },
  ],
  expected: {
    total: 10,
    tenants: { prop_dune: 9, prop_reef: 1 },
    withoutTenant: 0,
    outcomes: { failure: 2, denied: 1 },
    impersonated: 0,
    records: [
      { record: 'booking:bk_1042', tenantId: 'prop_dune', inTenant: 7, inProject: 8 },
      { record: 'payment:pay_78', tenantId: 'prop_dune', inTenant: 2, inProject: 2 },
    ],
  },
  findings: [
    {
      id: 'charged-after-cancelling',
      looksFor: 'both the cancellation and a later no-show fee',
      find: (history) => {
        const cancelled = history.first({ action: 'booking.cancelled', outcome: 'success' });
        const fee = history
          .all({ action: 'booking.no_show_fee.charged', outcome: 'success' })
          .find((event) => cancelled && event.occurredAt > cancelled.occurredAt);
        if (!cancelled || !fee) return;
        return {
          statement: `The booking was cancelled first, and a no-show fee of ${moneyOf(fee) ?? 'an unrecorded amount'} was charged afterwards.`,
          basis: 'recorded',
          evidence: idsOf(cancelled, fee),
        };
      },
    },
    {
      id: 'outdated-status',
      looksFor: 'which booking status the fee job used',
      find: (history) => {
        const cancelled = history.first({ action: 'booking.cancelled', outcome: 'success' });
        const fee = history.first({ action: 'booking.no_show_fee.charged', outcome: 'success' });
        const { statusRead, statusReadAt } = fee?.evidence ?? {};
        if (!cancelled || !fee || !statusRead || !statusReadAt || Date.parse(statusReadAt) >= Date.parse(cancelled.occurredAt)) return;
        return {
          statement: `The fee job used the status "${statusRead}", which it had read before the cancellation.`,
          basis: 'recorded',
          evidence: idsOf(cancelled, fee),
        };
      },
    },
    {
      id: 'fee-refunded',
      looksFor: 'a refund of the no-show fee',
      find: (history) => {
        const fee = history.first({ action: 'booking.no_show_fee.charged', outcome: 'success' });
        const refund = fee && history.first({ action: 'payment.refund', outcome: 'success', parentEventId: fee.id });
        if (!refund) return;
        const matches = moneyOf(refund) !== undefined && moneyOf(refund) === moneyOf(fee);
        return {
          statement: `${nameOf(refund.actor)} refunded ${moneyOf(refund) ?? 'an unrecorded amount'} with reason code ${refund.evidence.reasonCode ?? 'not recorded'}. ${matches ? 'That equals the fee.' : 'The recorded amounts do not show a full refund.'}`,
          basis: 'recorded',
          evidence: idsOf(refund),
        };
      },
    },
  ],
  caveats: (history) => {
    const refund = history.all({ action: 'payment.refund', outcome: 'success' }).at(-1);
    if (!refund) return [];
    return [
      {
        id: 'refund-arrival',
        statement: "The refund is recorded as successful by the application. Only the payment provider's record shows whether the guest received it.",
        evidence: idsOf(refund),
      },
    ];
  },
};
