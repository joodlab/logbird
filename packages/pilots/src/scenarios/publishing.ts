import { changeOf, elapsed, idsOf, nameOf, recovery } from '../answers';
import type { PilotScenario, PilotStep } from '../types';

export const publishingPilot: PilotScenario = {
  id: 'publishing',
  title: 'Publishing',
  question: 'Which correction ran, who published it, and which channel lagged?',
  focusTenant: 'pub_meridian',
  tenants: { pub_meridian: 'Meridian Post', pub_quarry: 'Quarry Weekly' },
  people: {
    usr_ana: { type: 'user', name: 'Ana Reyes', email: 'ana@meridian.example' },
    usr_ben: { type: 'user', name: 'Ben Holt', email: 'ben@meridian.example' },
    usr_cy: { type: 'user', name: 'Cy Lund', email: 'cy@quarry.example' },
  },
  steps: (): PilotStep[] => [
    {
      operation: 'A',
      action: 'story.submitted',
      actor: 'usr_ana',
      executor: 'api',
      tenant: 'pub_meridian',
      targets: ['story:st_7'],
      description: 'Ana Reyes submitted a story for review',
      evidence: { revision: 3 },
      withheld: ['draft', 'sourceIdentity'],
    },
    {
      operation: 'A',
      action: 'story.review.approved',
      actor: 'usr_ben',
      executor: 'api',
      tenant: 'pub_meridian',
      targets: ['story:st_7'],
      parent: 1,
      description: 'Ben Holt approved the story',
      changes: [{ field: 'status', before: 'submitted', after: 'approved' }],
      withheld: ['legalNote'],
    },
    {
      operation: 'A',
      action: 'story.published',
      actor: 'usr_ben',
      executor: 'publisher#1',
      tenant: 'pub_meridian',
      targets: ['story:st_7', 'channel:web'],
      parent: 2,
      description: 'The story was published on the web',
      changes: [{ field: 'status', before: 'approved', after: 'published' }],
      evidence: { revision: 3 },
      withheld: ['draft'],
    },
    {
      operation: 'A',
      action: 'story.distributed',
      outcome: 'partial',
      actor: 'usr_ben',
      executor: 'syndicator#1',
      tenant: 'pub_meridian',
      targets: ['story:st_7', 'channel:app', 'channel:newsletter'],
      parent: 3,
      description: 'The story reached one of two channels',
      evidence: { delivered: 1, failed: 1, failedChannel: 'newsletter', revision: 3 },
      withheld: ['subscriberList'],
    },
    {
      operation: 'B',
      action: 'story.corrected',
      actor: 'usr_ben',
      executor: 'api',
      tenant: 'pub_meridian',
      targets: ['story:st_7'],
      parent: 3,
      description: 'Ben Holt corrected the headline',
      changes: [{ field: 'headline', before: 'Bridge to open in May', after: 'Bridge to open in June' }],
      evidence: { revision: 4 },
      withheld: ['draft', 'legalNote'],
    },
    {
      operation: 'B',
      action: 'story.distributed',
      outcome: 'failure',
      actor: 'usr_ben',
      executor: 'syndicator#1',
      tenant: 'pub_meridian',
      targets: ['story:st_7', 'channel:newsletter'],
      parent: 5,
      description: 'Sending the correction to the newsletter failed',
      evidence: { code: 'provider_unavailable', revision: 4 },
      withheld: ['subscriberList'],
    },
    {
      operation: 'B',
      action: 'story.distributed',
      actor: 'usr_ben',
      executor: 'syndicator#2',
      tenant: 'pub_meridian',
      targets: ['story:st_7', 'channel:newsletter'],
      parent: 5,
      description: 'The correction was sent to the newsletter',
      evidence: { revision: 4 },
      withheld: ['subscriberList'],
    },
    {
      operation: 'C',
      action: 'story.embargo.lift',
      outcome: 'denied',
      actor: 'usr_ana',
      executor: 'api',
      tenant: 'pub_meridian',
      targets: ['story:st_7'],
      description: 'Ana Reyes was refused an embargo change',
      evidence: { missingPermission: 'embargo:lift' },
    },
    {
      operation: 'D',
      action: 'story.published',
      actor: 'usr_cy',
      executor: 'publisher#1',
      tenant: 'pub_quarry',
      targets: ['story:st_7', 'channel:web'],
      description: 'The story was published on the web',
      withheld: ['draft'],
    },
  ],
  viewers: [
    {
      id: 'editor',
      userId: 'usr_ben',
      role: 'customer_admin',
      label: 'Meridian editor',
      scope: { tenantId: 'pub_meridian' },
      canExport: true,
      sees: [1, 2, 3, 4, 5, 6, 7, 8],
    },
    {
      id: 'writer',
      userId: 'usr_ana',
      role: 'record_viewer',
      label: 'Meridian writer, own story',
      scope: { tenantId: 'pub_meridian', target: { type: 'story', id: 'st_7' } },
      canExport: false,
      sees: [1, 2, 3, 4, 5, 6, 7, 8],
    },
    {
      id: 'neighbor',
      userId: 'usr_cy',
      role: 'customer_admin',
      label: 'Quarry editor',
      scope: { tenantId: 'pub_quarry' },
      canExport: false,
      sees: [9],
    },
  ],
  expected: {
    total: 9,
    tenants: { pub_meridian: 8, pub_quarry: 1 },
    withoutTenant: 0,
    outcomes: { partial: 1, failure: 1, denied: 1 },
    impersonated: 0,
    records: [{ record: 'story:st_7', tenantId: 'pub_meridian', inTenant: 8, inProject: 9 }],
  },
  findings: [
    {
      id: 'correction',
      looksFor: 'a corrected headline',
      find: (history) => {
        const event = history.first({ action: 'story.corrected', outcome: 'success' });
        const change = changeOf(event, 'headline');
        if (!event || !change) return;
        return {
          statement: `${nameOf(event.actor)} corrected the headline from "${change.before ?? 'not recorded'}" to "${change.after ?? 'not recorded'}" (revision ${event.evidence.revision ?? 'not recorded'}).`,
          basis: 'recorded',
          evidence: idsOf(event),
        };
      },
    },
    {
      id: 'lagging-channel',
      looksFor: 'a correction that failed on a channel and later reached it',
      find: (history) => {
        const correction = history.first({ action: 'story.corrected', outcome: 'success' });
        const sent = recovery(history, { action: 'story.distributed' });
        if (!correction || sent?.failure.parentEventId !== correction.id) return;
        const { failure, success } = sent;
        const channel = failure.targets.find((target) => target.type === 'channel')?.id ?? 'not recorded';
        return {
          statement: `The ${channel} channel lagged: attempt ${failure.executor?.attempt} failed with code ${failure.evidence.code ?? 'not recorded'}, and attempt ${success.executor?.attempt} sent the correction ${elapsed(correction, success)} after it was made.`,
          basis: 'recorded',
          evidence: idsOf(failure, success),
        };
      },
    },
  ],
  caveats: (history) => {
    const partial = history.first({ action: 'story.distributed', outcome: 'partial' });
    const correction = history.first({ action: 'story.corrected', outcome: 'success' });
    const appUpdate = correction && history.first({ action: 'story.distributed', target: 'channel:app', parentEventId: correction.id });
    return [
      ...(partial
        ? [
            {
              id: 'partial-first-distribution',
              statement: `The first distribution was partial: ${partial.evidence.delivered} delivered and ${partial.evidence.failed} failed (${partial.evidence.failedChannel}). The story was not published everywhere at that point.`,
              evidence: idsOf(partial),
            },
          ]
        : []),
      ...(correction && !appUpdate
        ? [
            {
              id: 'app-correction',
              statement: 'No event in this view shows the correction reaching the app channel.',
              evidence: idsOf(correction),
            },
          ]
        : []),
    ];
  },
};
