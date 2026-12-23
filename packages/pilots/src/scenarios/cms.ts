import { changeOf, elapsed, idsOf, nameOf, recovery } from '../answers';
import type { PilotScenario, PilotStep } from '../types';

export const cmsPilot: PilotScenario = {
  id: 'cms',
  title: 'Multi-tenant CMS',
  question: "Who changed Harbor's cancellation policy, and why was its article late to publish?",
  focusTenant: 't_harbor',
  tenants: { t_harbor: 'Harbor Hotels', t_cedar: 'Cedar Lodge' },
  people: {
    usr_lina: { type: 'user', name: 'Lina Marsh', email: 'lina@harbor.example' },
    usr_omar: { type: 'user', name: 'Omar Quay', email: 'omar@harbor.example' },
    usr_rita: { type: 'user', name: 'Rita Vale (support)' },
    usr_sami: { type: 'user', name: 'Sami Birch', email: 'sami@cedar.example' },
    system: { type: 'system', name: 'Platform' },
  },
  recordNames: { 'website:site_h1': 'Harbor website', 'website:site_c1': 'Cedar website' },
  steps: (at): PilotStep[] => [
    {
      operation: 'A',
      action: 'article.updated',
      actor: 'usr_lina',
      executor: 'api',
      tenant: 't_harbor',
      targets: ['article:art_100', 'website:site_h1'],
      description: 'Lina Marsh edited an article',
      changes: [{ field: 'title', before: 'Summer by the harbour', after: 'Summer at the harbour' }, { field: 'body' }],
      withheld: ['body', 'excerpt'],
    },
    {
      operation: 'A',
      action: 'article.publish.requested',
      actor: 'usr_lina',
      executor: 'api',
      tenant: 't_harbor',
      targets: ['article:art_100', 'website:site_h1'],
      parent: 1,
      description: 'Lina Marsh scheduled the article for publishing',
      evidence: { scheduledFor: at(3) },
      withheld: ['body'],
    },
    {
      operation: 'A',
      action: 'article.publish',
      outcome: 'failure',
      actor: 'usr_lina',
      executor: 'publisher#1',
      tenant: 't_harbor',
      targets: ['article:art_100', 'website:site_h1'],
      parent: 2,
      description: 'Publishing the article failed',
      evidence: { code: 'cdn_timeout' },
      withheld: ['cdnResponse'],
    },
    {
      operation: 'A',
      action: 'article.publish',
      actor: 'usr_lina',
      executor: 'publisher#2',
      tenant: 't_harbor',
      targets: ['article:art_100', 'website:site_h1'],
      parent: 2,
      description: 'The article was published',
      changes: [{ field: 'status', before: 'draft', after: 'published' }],
      withheld: ['cdnResponse'],
    },
    {
      operation: 'B',
      action: 'support.session.started',
      actor: 'usr_omar',
      impersonator: 'usr_rita',
      executor: 'api',
      tenant: 't_harbor',
      targets: ['user:usr_omar'],
      description: "Rita Vale started a support session in Omar Quay's account",
      evidence: { reasonCode: 'customer_request' },
      withheld: ['supportNote'],
    },
    {
      operation: 'B',
      action: 'website.settings.updated',
      actor: 'usr_omar',
      impersonator: 'usr_rita',
      executor: 'api',
      tenant: 't_harbor',
      targets: ['website:site_h1'],
      parent: 5,
      description: "Rita Vale changed the cancellation policy in Omar Quay's account",
      changes: [{ field: 'cancellationHours', before: 24, after: 48 }],
      withheld: ['analyticsCredential'],
    },
    {
      operation: 'B',
      action: 'support.session.ended',
      actor: 'usr_omar',
      impersonator: 'usr_rita',
      executor: 'api',
      tenant: 't_harbor',
      targets: ['user:usr_omar'],
      parent: 5,
      description: 'Rita Vale ended the support session',
    },
    {
      operation: 'C',
      action: 'member.role.update',
      outcome: 'denied',
      actor: 'usr_lina',
      executor: 'api',
      tenant: 't_harbor',
      targets: ['member:usr_omar'],
      description: "Lina Marsh was refused a change to a member's role",
      evidence: { missingPermission: 'members:write' },
    },
    {
      operation: 'D',
      action: 'integration.secret.rotated',
      actor: 'usr_omar',
      executor: 'api',
      tenant: 't_harbor',
      targets: ['integration:int_mail'],
      description: 'Omar Quay rotated the mail integration credential',
      changes: [{ field: 'credential', before: '[redacted]', after: '[redacted]' }],
      withheld: ['oldCredential', 'newCredential'],
    },
    {
      operation: 'E',
      action: 'article.updated',
      actor: 'usr_sami',
      executor: 'api',
      tenant: 't_cedar',
      targets: ['article:art_100', 'website:site_c1'],
      description: 'Sami Birch edited an article',
      changes: [{ field: 'title', before: 'Autumn walks', after: 'Autumn forest walks' }],
      withheld: ['body'],
    },
    {
      operation: 'F',
      action: 'cache.purge',
      outcome: 'failure',
      actor: 'system',
      executor: 'cache-worker#1',
      targets: ['cache:edge'],
      description: 'Purging the edge cache failed',
      evidence: { code: 'purge_rejected' },
      withheld: ['cdnResponse'],
    },
  ],
  viewers: [
    {
      id: 'owner',
      userId: 'usr_omar',
      role: 'customer_admin',
      label: 'Harbor owner',
      scope: { tenantId: 't_harbor', actionPrefixes: ['article.', 'website.', 'support.', 'member.', 'integration.'] },
      canExport: true,
      sees: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    },
    {
      id: 'website',
      userId: 'usr_lina',
      role: 'record_viewer',
      label: 'Harbor website editor',
      scope: { tenantId: 't_harbor', target: { type: 'website', id: 'site_h1' } },
      canExport: false,
      sees: [1, 2, 3, 4, 6],
    },
    {
      id: 'support',
      userId: 'usr_rita',
      role: 'support_investigator',
      label: 'Support, assigned to Harbor',
      scope: { tenantId: 't_harbor' },
      canExport: false,
      sees: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    },
    {
      id: 'neighbor',
      userId: 'usr_sami',
      role: 'customer_admin',
      label: 'Cedar editor',
      scope: { tenantId: 't_cedar' },
      canExport: false,
      sees: [10],
    },
  ],
  expected: {
    total: 11,
    tenants: { t_harbor: 9, t_cedar: 1 },
    withoutTenant: 1,
    outcomes: { failure: 2, denied: 1 },
    impersonated: 3,
    records: [
      { record: 'article:art_100', tenantId: 't_harbor', inTenant: 4, inProject: 5 },
      { record: 'website:site_h1', tenantId: 't_harbor', inTenant: 5, inProject: 5 },
    ],
  },
  findings: [
    {
      id: 'policy-change',
      looksFor: 'a change to the cancellation policy',
      find: (history) => {
        const event = history.all({ action: 'website.settings.updated', outcome: 'success' }).find((change) => changeOf(change, 'cancellationHours'));
        const change = changeOf(event, 'cancellationHours');
        if (!event || !change) return;
        const who = event.impersonator ? `${nameOf(event.impersonator)}, acting in the account of ${nameOf(event.actor)},` : nameOf(event.actor);
        return {
          statement: `${who} changed the cancellation notice from ${change.before ?? 'an unrecorded value'} to ${change.after ?? 'an unrecorded value'} hours.`,
          basis: 'recorded',
          evidence: idsOf(...history.ancestors(event.id), event),
        };
      },
    },
    {
      id: 'publish-delay',
      looksFor: 'a failed publish that later succeeded',
      find: (history) => {
        const publish = recovery(history, { action: 'article.publish' });
        if (!publish) return;
        const { failure, success } = publish;
        return {
          statement: `Publishing failed on attempt ${failure.executor?.attempt} with code ${failure.evidence.code ?? 'not recorded'} and succeeded on attempt ${success.executor?.attempt}, ${elapsed(failure, success)} later.`,
          basis: 'recorded',
          evidence: idsOf(...history.ancestors(success.id), failure, success),
        };
      },
    },
  ],
  caveats: (history) => {
    const failure = history.first({ action: 'article.publish', outcome: 'failure' });
    const session = history.first({ action: 'support.session.started' });
    return [
      ...(failure
        ? [
            {
              id: 'timeout-cause',
              statement: 'The code is what the publisher reported. The events do not say why the content network timed out.',
              evidence: idsOf(failure),
            },
          ]
        : []),
      ...(session
        ? [
            {
              id: 'account-owner-consent',
              statement: `The session records reason code ${session.evidence.reasonCode ?? 'not recorded'}. It does not prove that ${nameOf(session.actor)} approved this change.`,
              evidence: idsOf(session),
            },
          ]
        : []),
    ];
  },
};
