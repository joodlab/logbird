import { idsOf, nameOf, recovery } from '../answers';
import type { PilotScenario, PilotStep } from '../types';

const CONTACT = 'contact:con_55';

export const crmPilot: PilotScenario = {
  id: 'crm',
  title: 'CRM',
  question: 'Why was a contact emailed after withdrawing consent, and who exported contacts?',
  focusTenant: 'org_tern',
  tenants: { org_tern: 'Tern Supplies', org_wren: 'Wren Studio' },
  people: {
    // Contacts and guests stay opaque ids: Logbird has no per-person erasure.
    con_55: { type: 'contact' },
    usr_hana: { type: 'user', name: 'Hana Frost', email: 'hana@tern.example' },
    usr_ivan: { type: 'user', name: 'Ivan Pike', email: 'ivan@tern.example' },
    usr_jude: { type: 'user', name: 'Jude Lark', email: 'jude@wren.example' },
    system: { type: 'system', name: 'CRM sync' },
  },
  steps: (at): PilotStep[] => [
    {
      operation: 'A',
      action: 'contact.consent.withdrawn',
      actor: 'con_55',
      executor: 'webhook',
      tenant: 'org_tern',
      targets: [CONTACT],
      description: 'A contact withdrew marketing consent',
      changes: [{ field: 'marketingConsent', before: true, after: false }],
      withheld: ['emailAddress', 'phoneNumber'],
    },
    {
      operation: 'A',
      action: 'contact.sync',
      outcome: 'failure',
      actor: 'system',
      executor: 'crm-sync#1',
      tenant: 'org_tern',
      targets: [CONTACT],
      parent: 1,
      description: 'Syncing the consent change failed',
      evidence: { code: 'provider_unavailable' },
      withheld: ['providerResponse'],
    },
    {
      operation: 'B',
      action: 'campaign.send',
      outcome: 'partial',
      actor: 'usr_hana',
      executor: 'campaign#1',
      tenant: 'org_tern',
      targets: ['campaign:cmp_9', CONTACT, 'contact:con_56', 'contact:con_57'],
      description: 'A campaign reached two of three contacts',
      evidence: { sent: 2, failed: 1, consentSnapshotAt: at(0) },
      withheld: ['messageText', 'recipientAddresses'],
    },
    {
      operation: 'A',
      action: 'contact.sync',
      actor: 'system',
      executor: 'crm-sync#2',
      tenant: 'org_tern',
      targets: [CONTACT],
      parent: 1,
      description: 'The consent change was synced',
      evidence: { suppressionApplied: true },
      withheld: ['providerResponse'],
    },
    {
      operation: 'C',
      action: 'contact.owner.changed',
      actor: 'usr_hana',
      executor: 'api',
      tenant: 'org_tern',
      targets: [CONTACT],
      description: "Hana Frost changed a contact's owner",
      changes: [{ field: 'owner', before: 'usr_hana', after: 'usr_ivan' }],
      withheld: ['contactNote'],
    },
    {
      operation: 'D',
      action: 'contacts.exported',
      outcome: 'denied',
      actor: 'usr_ivan',
      executor: 'api',
      tenant: 'org_tern',
      targets: ['segment:seg_all'],
      description: 'Ivan Pike was refused a contact export',
      evidence: { missingPermission: 'contacts:export' },
    },
    {
      operation: 'E',
      action: 'contacts.exported',
      actor: 'usr_hana',
      executor: 'api',
      tenant: 'org_tern',
      targets: ['segment:seg_all'],
      description: 'Hana Frost exported contacts',
      evidence: { rows: 3, purposeCode: 'quarterly_review' },
      withheld: ['exportedRows'],
    },
    {
      operation: 'F',
      action: 'contacts.merged',
      actor: 'usr_hana',
      executor: 'api',
      tenant: 'org_tern',
      targets: ['contact:con_56', 'contact:con_57'],
      description: 'Hana Frost merged two contacts',
      evidence: { mergedFrom: 'con_57', mergedInto: 'con_56' },
      withheld: ['contactNote'],
    },
    {
      operation: 'G',
      action: 'contact.owner.changed',
      actor: 'usr_jude',
      executor: 'api',
      tenant: 'org_wren',
      targets: [CONTACT],
      description: "Jude Lark changed a contact's owner",
      withheld: ['contactNote'],
    },
  ],
  viewers: [
    {
      id: 'campaigns',
      userId: 'usr_hana',
      role: 'customer_admin',
      label: 'Tern campaign manager',
      scope: { tenantId: 'org_tern' },
      canExport: true,
      sees: [1, 2, 3, 4, 5, 6, 7, 8],
    },
    {
      id: 'sales',
      userId: 'usr_ivan',
      role: 'record_viewer',
      label: 'Tern seller, one contact',
      scope: { tenantId: 'org_tern', target: { type: 'contact', id: 'con_55' } },
      canExport: false,
      sees: [1, 2, 3, 4, 5],
    },
    {
      id: 'neighbor',
      userId: 'usr_jude',
      role: 'customer_admin',
      label: 'Wren admin',
      scope: { tenantId: 'org_wren' },
      canExport: false,
      sees: [9],
    },
  ],
  expected: {
    total: 9,
    tenants: { org_tern: 8, org_wren: 1 },
    withoutTenant: 0,
    outcomes: { failure: 1, partial: 1, denied: 1 },
    impersonated: 0,
    records: [{ record: CONTACT, tenantId: 'org_tern', inTenant: 5, inProject: 6 }],
  },
  findings: [
    {
      id: 'exposure-window',
      looksFor: 'a campaign that included the contact before the consent change was synced',
      find: (history) => {
        const withdrawn = history.first({ action: 'contact.consent.withdrawn', target: CONTACT });
        const sync = recovery(history, { action: 'contact.sync', target: CONTACT });
        if (!withdrawn || sync?.failure.parentEventId !== withdrawn.id) return;
        const campaign = history
          .all({ action: 'campaign.send', target: CONTACT })
          .find((event) => event.occurredAt > withdrawn.occurredAt && event.occurredAt < sync.success.occurredAt);
        if (!campaign) return;
        return {
          statement: `The contact withdrew consent, and the first sync of that change failed with code ${sync.failure.evidence.code ?? 'not recorded'}. A campaign including the contact ran before the second sync applied the suppression.`,
          basis: 'recorded',
          evidence: idsOf(withdrawn, sync.failure, campaign, sync.success),
        };
      },
    },
    {
      id: 'exporter',
      looksFor: 'a completed contact export',
      find: (history) => {
        const exported = history.first({ action: 'contacts.exported', outcome: 'success' });
        if (!exported) return;
        return {
          statement: `${nameOf(exported.actor)} exported ${exported.evidence.rows ?? 'an unrecorded number of'} contacts with purpose code ${exported.evidence.purposeCode ?? 'not recorded'}.`,
          basis: 'recorded',
          evidence: idsOf(exported),
        };
      },
    },
  ],
  caveats: (history) => {
    const campaign = history.first({ action: 'campaign.send', target: CONTACT });
    if (!campaign) return [];
    return [
      {
        id: 'delivery-not-proven',
        statement: `The contact was included in the campaign, but delivery is not proven. The campaign records ${campaign.evidence.sent} sent and ${campaign.evidence.failed} failed without naming which contact failed.`,
        evidence: idsOf(campaign),
      },
    ];
  },
};
