import { idsOf, nameOf, recovery } from '../answers';
import type { PilotScenario, PilotStep } from '../types';

export const accountingPilot: PilotScenario = {
  id: 'accounting',
  title: 'Accounting',
  question: 'Why did an approved invoice post late, and who reopened the period?',
  focusTenant: 'books_orchid',
  tenants: { books_orchid: 'Orchid Trading', books_slate: 'Slate Works' },
  people: {
    usr_dana: { type: 'user', name: 'Dana Iver', email: 'dana@orchid.example' },
    usr_eli: { type: 'user', name: 'Eli Stone', email: 'eli@orchid.example' },
    usr_fay: { type: 'user', name: 'Fay Moss (reviewer)', email: 'fay@review.example' },
    usr_gus: { type: 'user', name: 'Gus Hale', email: 'gus@slate.example' },
  },
  steps: (): PilotStep[] => [
    {
      operation: 'A',
      action: 'invoice.approved',
      actor: 'usr_dana',
      executor: 'api',
      tenant: 'books_orchid',
      targets: ['invoice:inv_88'],
      description: 'Dana Iver approved an invoice',
      changes: [{ field: 'status', before: 'pending', after: 'approved' }],
      evidence: { amount: '1250.00', currency: 'USD' },
      withheld: ['attachment', 'taxId'],
    },
    {
      operation: 'A',
      action: 'journal.post',
      outcome: 'failure',
      actor: 'usr_dana',
      executor: 'ledger#1',
      tenant: 'books_orchid',
      targets: ['invoice:inv_88', 'journal:je_400'],
      parent: 1,
      description: 'Posting the journal failed',
      evidence: { code: 'period_closed', period: '2026-11' },
      withheld: ['journalLines'],
    },
    {
      operation: 'B',
      action: 'period.reopen',
      outcome: 'denied',
      actor: 'usr_dana',
      executor: 'api',
      tenant: 'books_orchid',
      targets: ['period:2026-11'],
      description: 'Dana Iver was refused a period reopening',
      evidence: { requiredRole: 'controller' },
    },
    {
      operation: 'C',
      action: 'period.reopened',
      actor: 'usr_eli',
      executor: 'api',
      tenant: 'books_orchid',
      targets: ['period:2026-11'],
      description: 'Eli Stone reopened the period',
      changes: [{ field: 'status', before: 'closed', after: 'open' }],
      evidence: { reasonCode: 'late_invoice' },
      withheld: ['internalNote'],
    },
    {
      operation: 'A',
      action: 'journal.post',
      actor: 'usr_dana',
      executor: 'ledger#2',
      tenant: 'books_orchid',
      targets: ['invoice:inv_88', 'journal:je_400'],
      parent: 1,
      description: 'The journal was posted',
      changes: [{ field: 'status', before: 'unposted', after: 'posted' }],
      evidence: { amount: '1250.00', currency: 'USD', period: '2026-11' },
      withheld: ['journalLines'],
    },
    {
      operation: 'C',
      action: 'period.closed',
      actor: 'usr_eli',
      executor: 'api',
      tenant: 'books_orchid',
      targets: ['period:2026-11'],
      parent: 4,
      description: 'Eli Stone closed the period again',
      changes: [{ field: 'status', before: 'open', after: 'closed' }],
    },
    {
      operation: 'D',
      action: 'payout_account.updated',
      actor: 'usr_eli',
      executor: 'api',
      tenant: 'books_orchid',
      targets: ['payout_account:pa_3'],
      description: 'Eli Stone changed a payout account',
      changes: [{ field: 'accountNumber', before: '[redacted]', after: '[redacted]' }],
      withheld: ['oldAccountNumber', 'newAccountNumber'],
    },
    {
      operation: 'E',
      action: 'report.exported',
      actor: 'usr_fay',
      executor: 'api',
      tenant: 'books_orchid',
      targets: ['report:tb_2026_11'],
      description: 'Fay Moss exported the trial balance',
      evidence: { rows: 42 },
      withheld: ['payrollLines'],
    },
    {
      operation: 'F',
      action: 'invoice.approved',
      actor: 'usr_gus',
      executor: 'api',
      tenant: 'books_slate',
      targets: ['invoice:inv_88'],
      description: 'Gus Hale approved an invoice',
      withheld: ['attachment'],
    },
  ],
  viewers: [
    {
      id: 'controller',
      userId: 'usr_eli',
      role: 'customer_admin',
      label: 'Orchid controller',
      scope: { tenantId: 'books_orchid' },
      canExport: true,
      sees: [1, 2, 3, 4, 5, 6, 7, 8],
    },
    {
      id: 'approver',
      userId: 'usr_dana',
      role: 'customer_admin',
      label: 'Orchid approver',
      scope: { tenantId: 'books_orchid', actionPrefixes: ['invoice.', 'journal.', 'period.'] },
      canExport: false,
      sees: [1, 2, 3, 4, 5, 6],
    },
    {
      id: 'reviewer',
      userId: 'usr_fay',
      role: 'record_viewer',
      label: 'External reviewer, one period',
      scope: { tenantId: 'books_orchid', target: { type: 'period', id: '2026-11' } },
      canExport: false,
      sees: [3, 4, 6],
    },
    {
      id: 'neighbor',
      userId: 'usr_gus',
      role: 'customer_admin',
      label: 'Slate approver',
      scope: { tenantId: 'books_slate' },
      canExport: false,
      sees: [9],
    },
  ],
  expected: {
    total: 9,
    tenants: { books_orchid: 8, books_slate: 1 },
    withoutTenant: 0,
    outcomes: { failure: 1, denied: 1 },
    impersonated: 0,
    records: [
      { record: 'invoice:inv_88', tenantId: 'books_orchid', inTenant: 3, inProject: 4 },
      { record: 'period:2026-11', tenantId: 'books_orchid', inTenant: 3, inProject: 3 },
    ],
  },
  findings: [
    {
      id: 'first-posting-failed',
      looksFor: 'a failed journal posting',
      find: (history) => {
        const event = history.first({ action: 'journal.post', outcome: 'failure' });
        if (!event) return;
        return {
          statement: `Posting attempt ${event.executor?.attempt} failed with code ${event.evidence.code ?? 'not recorded'}.`,
          basis: 'recorded',
          evidence: idsOf(event),
        };
      },
    },
    {
      id: 'reopened-by',
      looksFor: 'the period being reopened',
      find: (history) => {
        const event = history.first({ action: 'period.reopened', outcome: 'success' });
        if (!event) return;
        return {
          statement: `${nameOf(event.actor)} reopened period ${event.targets.find((target) => target.type === 'period')?.id} with reason code ${event.evidence.reasonCode ?? 'not recorded'}.`,
          basis: 'recorded',
          evidence: idsOf(event),
        };
      },
    },
    {
      id: 'posted-after-retry',
      looksFor: 'a later posting attempt that succeeded',
      find: (history) => {
        const posting = recovery(history, { action: 'journal.post' });
        if (!posting) return;
        return {
          statement: `Posting attempt ${posting.success.executor?.attempt} succeeded.`,
          basis: 'recorded',
          evidence: idsOf(posting.success),
        };
      },
    },
    {
      id: 'reopening-allowed-posting',
      looksFor: 'a reopening between the two posting attempts',
      find: (history) => {
        const posting = recovery(history, { action: 'journal.post' });
        const period = posting?.failure.evidence.period;
        const reopened = period ? history.first({ action: 'period.reopened', outcome: 'success', target: `period:${period}` }) : undefined;
        if (!posting || !reopened) return;
        if (reopened.occurredAt < posting.failure.occurredAt || reopened.occurredAt > posting.success.occurredAt) return;
        return {
          statement: `Period ${period} was reopened after the failure and before the successful attempt, which fits the reopening as what let the invoice post.`,
          basis: 'inferred',
          evidence: idsOf(reopened, posting.success),
        };
      },
    },
  ],
  caveats: (history) => {
    const posted = history.first({ action: 'journal.post', outcome: 'success' });
    if (!posted) return [];
    return [
      {
        id: 'no-recorded-link',
        statement: 'The reopening and the successful posting share a period and an order in time. No event records one as the cause of the other.',
        evidence: idsOf(history.first({ action: 'period.reopened', outcome: 'success' }), posted),
      },
      {
        id: 'ledger-decides',
        statement: 'This history is not the ledger. If the two disagree, the ledger is right.',
        evidence: idsOf(posted),
      },
    ];
  },
};
