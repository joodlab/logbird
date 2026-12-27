import { idsOf, moneyOf, nameOf } from '../answers';
import type { PilotScenario, PilotStep } from '../types';

export const agentPilot: PilotScenario = {
  id: 'agent',
  title: 'AI agent operations',
  question: 'Did the agent act within what a person approved, and was the refund sent twice?',
  focusTenant: 'ws_lark',
  tenants: { ws_lark: 'Lark Outfitters', ws_finch: 'Finch Goods' },
  people: {
    usr_kai: { type: 'user', name: 'Kai Rowe', email: 'kai@lark.example' },
    usr_mona: { type: 'user', name: 'Mona Dell', email: 'mona@lark.example' },
    usr_noor: { type: 'user', name: 'Noor Finch', email: 'noor@finch.example' },
    system: { type: 'system', name: 'Payments' },
  },
  steps: (): PilotStep[] => [
    {
      operation: 'A',
      action: 'agent.run.started',
      outcome: 'unknown',
      actor: 'usr_kai',
      executor: 'support-agent',
      tenant: 'ws_lark',
      targets: ['agent_run:run_12', 'ticket:tic_31'],
      description: 'Kai Rowe started an agent run',
      evidence: { agentVersion: '2.4.0', policyVersion: 'refunds-7' },
      withheld: ['prompt'],
    },
    {
      operation: 'A',
      action: 'agent.tool.attempted',
      actor: 'usr_kai',
      executor: 'support-agent',
      tenant: 'ws_lark',
      targets: ['agent_run:run_12', 'order:ord_900'],
      parent: 1,
      description: 'The agent looked up an order',
      evidence: { tool: 'lookup_order' },
      withheld: ['toolResponse'],
    },
    {
      operation: 'A',
      action: 'agent.approval.requested',
      outcome: 'unknown',
      actor: 'usr_kai',
      executor: 'support-agent',
      tenant: 'ws_lark',
      targets: ['agent_run:run_12', 'approval:apr_5', 'order:ord_900'],
      parent: 1,
      description: 'The agent asked for approval of a refund',
      evidence: { tool: 'refund', amount: '40.00', currency: 'USD' },
      withheld: ['modelReasoning'],
    },
    {
      operation: 'A',
      action: 'agent.approval.decided',
      actor: 'usr_mona',
      executor: 'api',
      tenant: 'ws_lark',
      targets: ['agent_run:run_12', 'approval:apr_5'],
      parent: 3,
      description: 'Mona Dell approved the refund',
      changes: [{ field: 'status', before: 'pending', after: 'approved' }],
      evidence: { amount: '40.00', currency: 'USD' },
    },
    {
      operation: 'A',
      action: 'payment.refund',
      outcome: 'unknown',
      actor: 'usr_kai',
      executor: 'support-agent#1',
      tenant: 'ws_lark',
      targets: ['agent_run:run_12', 'order:ord_900', 'approval:apr_5'],
      parent: 4,
      description: 'The refund call timed out without a result',
      evidence: { code: 'provider_timeout', amount: '40.00', currency: 'USD', idempotencyReference: 'refund-apr_5' },
      withheld: ['toolResponse'],
    },
    {
      operation: 'A',
      action: 'payment.refund.reconciled',
      actor: 'system',
      executor: 'payments-worker#1',
      tenant: 'ws_lark',
      targets: ['agent_run:run_12', 'order:ord_900'],
      parent: 5,
      description: 'The refund result was reconciled with the provider',
      changes: [{ field: 'refundStatus', before: 'unknown', after: 'refunded' }],
      evidence: { providerRefunds: 1, amount: '40.00', currency: 'USD', idempotencyReference: 'refund-apr_5' },
      withheld: ['providerResponse'],
    },
    {
      operation: 'A',
      action: 'agent.tool.denied',
      outcome: 'denied',
      actor: 'usr_kai',
      executor: 'support-agent',
      tenant: 'ws_lark',
      targets: ['agent_run:run_12', 'customer:cus_4'],
      parent: 1,
      description: 'The agent was refused a tool',
      evidence: { tool: 'delete_customer', reasonCode: 'tool_not_allowed' },
      withheld: ['modelReasoning'],
    },
    {
      operation: 'A',
      action: 'agent.run.finished',
      outcome: 'partial',
      actor: 'usr_kai',
      executor: 'support-agent',
      tenant: 'ws_lark',
      targets: ['agent_run:run_12', 'ticket:tic_31'],
      parent: 1,
      description: 'The agent run finished with one action refused',
      evidence: { completed: 1, refused: 1 },
      withheld: ['retrievedDocuments'],
    },
    {
      operation: 'B',
      action: 'agent.run.started',
      outcome: 'unknown',
      actor: 'usr_noor',
      executor: 'support-agent',
      tenant: 'ws_finch',
      targets: ['agent_run:run_12'],
      description: 'Noor Finch started an agent run',
      withheld: ['prompt'],
    },
  ],
  viewers: [
    {
      id: 'approver',
      userId: 'usr_mona',
      role: 'customer_admin',
      label: 'Lark approver',
      scope: { tenantId: 'ws_lark' },
      canExport: true,
      sees: [1, 2, 3, 4, 5, 6, 7, 8],
    },
    {
      id: 'requester',
      userId: 'usr_kai',
      role: 'record_viewer',
      label: 'Lark requester, one run',
      scope: { tenantId: 'ws_lark', target: { type: 'agent_run', id: 'run_12' } },
      canExport: false,
      sees: [1, 2, 3, 4, 5, 6, 7, 8],
    },
    {
      id: 'order-desk',
      userId: 'usr_lee',
      role: 'record_viewer',
      label: 'Lark order desk, one order',
      scope: { tenantId: 'ws_lark', target: { type: 'order', id: 'ord_900' } },
      canExport: false,
      sees: [2, 3, 5, 6],
    },
    {
      id: 'neighbor',
      userId: 'usr_noor',
      role: 'customer_admin',
      label: 'Finch admin',
      scope: { tenantId: 'ws_finch' },
      canExport: false,
      sees: [9],
    },
  ],
  expected: {
    total: 9,
    tenants: { ws_lark: 8, ws_finch: 1 },
    withoutTenant: 0,
    outcomes: { unknown: 4, denied: 1, partial: 1 },
    impersonated: 0,
    records: [
      { record: 'agent_run:run_12', tenantId: 'ws_lark', inTenant: 8, inProject: 9 },
      { record: 'order:ord_900', tenantId: 'ws_lark', inTenant: 4, inProject: 4 },
    ],
  },
  findings: [
    {
      id: 'refund-authority',
      looksFor: 'an approval request and the decision on it',
      find: (history) => {
        const approval = history.first({ action: 'agent.approval.decided', outcome: 'success' });
        const requested = approval?.parentEventId ? history.get(approval.parentEventId) : undefined;
        if (!approval || requested?.action !== 'agent.approval.requested') return;
        const asked = moneyOf(requested);
        const allowed = moneyOf(approval);
        const samePerson = requested.actor?.id === approval.actor?.id;
        const amounts =
          asked && asked === allowed
            ? `${allowed}, the amount the agent asked for`
            : `${allowed ?? 'an unrecorded amount'}, while the agent asked for ${asked ?? 'an unrecorded amount'}`;
        return {
          statement: `${nameOf(approval.actor)} approved a refund of ${amounts}. ${samePerson ? 'The same person requested and approved it.' : `The run belonged to a different person, ${nameOf(requested.actor)}.`}`,
          basis: 'recorded',
          evidence: idsOf(requested, approval),
        };
      },
    },
    {
      id: 'refund-count',
      looksFor: 'a refund and its reconciled result',
      find: (history) => {
        const reconciled = history.first({ action: 'payment.refund.reconciled', outcome: 'success' });
        const refund = reconciled?.parentEventId ? history.get(reconciled.parentEventId) : undefined;
        if (!reconciled || refund?.action !== 'payment.refund') return;
        const calls = history.all({ action: 'payment.refund' });
        const count = reconciled.evidence.providerRefunds;
        return {
          statement: `The history holds ${calls.length} refund ${calls.length === 1 ? 'call' : 'calls'}. The first result was ${refund.outcome}, and reconciliation then recorded ${count ?? 'an unrecorded number of'} provider ${count === '1' ? 'refund' : 'refunds'}.`,
          basis: 'recorded',
          evidence: idsOf(...calls, reconciled),
        };
      },
    },
    {
      id: 'tool-boundary',
      looksFor: 'a tool the policy refused',
      find: (history) => {
        const refused = history.first({ action: 'agent.tool.denied' });
        if (!refused) return;
        return {
          statement: `The agent tried ${refused.evidence.tool ?? 'an unrecorded tool'} and the policy refused it with code ${refused.evidence.reasonCode ?? 'not recorded'}.`,
          basis: 'recorded',
          evidence: idsOf(refused),
        };
      },
    },
  ],
  caveats: (history) => {
    const reconciled = history.first({ action: 'payment.refund.reconciled' });
    const run = history.first({ action: 'agent.run.started' });
    return [
      ...(reconciled
        ? [
            {
              id: 'provider-record',
              statement: "The count is what the application reconciled. The payment provider's own record is needed to prove a single payment.",
              evidence: idsOf(reconciled),
            },
          ]
        : []),
      ...(run
        ? [
            {
              id: 'reported-actions-only',
              statement: 'The events show what the application reported. They do not prove the agent did nothing else.',
              evidence: idsOf(run),
            },
          ]
        : []),
    ];
  },
};
