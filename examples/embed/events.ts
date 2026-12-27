import type { AuditEvent } from '@logbird/sdk/read';

const HOUR = 3_600_000;
const lina = { type: 'user', id: 'usr_lina', name: 'Lina Haddad', email: 'lina@example.invalid' };
const omar = { type: 'user', id: 'usr_omar', name: 'Omar Said', email: 'omar@example.invalid' };
const nightly = { type: 'system', id: 'nightly', name: 'Nightly schedule', email: '' };
const guide = { type: 'article', id: 'art_100', name: 'Spring guide' };
const menu = { type: 'article', id: 'art_200', name: 'قائمة المطعم' };
const site = { type: 'website', id: 'site_42', name: 'azure.example' };

type Given = Partial<Omit<AuditEvent, 'context'>> & { hoursAgo: number; action: string; context?: Partial<AuditEvent['context']> };
let next = 0;
function event(now: number, { hoursAgo, context, ...given }: Given): AuditEvent {
  const timestamp = new Date(now - hoursAgo * HOUR).toISOString();
  return {
    id: `evt_${String(++next).padStart(4, '0')}`,
    projectId: 'prj_demo',
    timestamp,
    receivedAt: timestamp,
    environment: 'production',
    category: given.action.split('.')[0] ?? '',
    outcome: 'success',
    severity: 'info',
    description: '',
    actor: lina,
    impersonator: null,
    executor: { type: 'api', id: 'cms-api', name: 'CMS API', jobId: '', attempt: 0 },
    tenant: { id: 'biz_atlas', name: 'Atlas Media' },
    source: null,
    targets: [guide, site],
    changes: [],
    attributes: {},
    conformance: 100,
    schemaVersion: '1',
    sdk: 'example',
    ...given,
    context: {
      operationId: '',
      parentEventId: '',
      requestId: '',
      traceId: '',
      ip: '203.0.113.9',
      userAgent: 'Mozilla/5.0 (fictional)',
      client: { browser: { name: 'Firefox' }, os: { name: 'Windows' } },
      ...context,
    },
  };
}

const intro = 'The old town is quiet in March. Bring a light jacket and book the boat tour early, because seats sell out in the first week.';

/** Fictional events of two tenants. The second one is there to show that a token cannot reach it. */
export function fictionalEvents(now: number): AuditEvent[] {
  next = 0;
  const published = event(now, {
    hoursAgo: 30,
    action: 'article.scheduled',
    description: 'Lina Haddad scheduled Spring guide',
    context: { operationId: 'op_publish' },
    changes: [{ field: 'status', before: 'DRAFT', after: 'SCHEDULED', beforeKind: 'string', afterKind: 'string' }],
  });
  const worker = { type: 'worker', id: 'cms-worker', name: 'CMS worker', jobId: 'job_41', attempt: 1 };
  const job = { executor: worker, context: { operationId: 'op_publish', parentEventId: published.id, ip: '', userAgent: '', client: undefined } };
  return [
    published,
    event(now, { ...job, hoursAgo: 29, action: 'job.failed', outcome: 'failure', description: 'Publishing Spring guide failed' }),
    event(now, {
      ...job,
      executor: { ...worker, attempt: 2 },
      hoursAgo: 28,
      action: 'article.published',
      description: 'Spring guide was published',
      changes: [
        { field: 'status', before: 'SCHEDULED', after: 'PUBLISHED', beforeKind: 'string', afterKind: 'string' },
        { field: 'publishedAt', before: '', after: new Date(now - 28 * HOUR).toISOString(), beforeKind: 'absent', afterKind: 'string' },
      ],
    }),
    event(now, {
      hoursAgo: 20,
      action: 'article.updated',
      description: 'Omar Said edited Spring guide',
      actor: omar,
      changes: [
        { field: 'intro', before: intro, after: intro.replace('a light jacket', 'a warm coat'), beforeKind: 'string', afterKind: 'string' },
        { field: 'price', before: '10', after: '12', beforeKind: 'number', afterKind: 'number' },
        { field: 'priceLabel', before: '10', after: '12', beforeKind: 'string', afterKind: 'string' },
        { field: 'subtitle', before: '', after: 'null', beforeKind: 'string', afterKind: 'string' },
        { field: 'note', before: 'null', after: '', beforeKind: 'null', afterKind: 'absent' },
        { field: 'oldNote', before: '', after: 'null' },
        { field: 'embedKey', before: '[redacted]', after: '[redacted]', beforeKind: 'string', afterKind: 'string' },
      ],
    }),
    event(now, {
      hoursAgo: 12,
      action: 'article.updated',
      description: 'عدّلت لينا حداد قائمة المطعم',
      targets: [menu, site],
      changes: [{ field: 'title', before: 'قائمة الغداء', after: 'قائمة الغداء والعشاء', beforeKind: 'string', afterKind: 'string' }],
    }),
    event(now, {
      hoursAgo: 6,
      action: 'article.updated',
      outcome: 'denied',
      description: 'Lina Haddad could not edit Spring guide',
      impersonator: { id: 'usr_rita', name: 'Rita Support' },
    }),
    event(now, { hoursAgo: 3, action: 'member.invited', description: '', targets: [{ type: 'user', id: 'usr_noor', name: 'Noor Editor' }] }),
    ...Array.from({ length: 60 }, (_, index) =>
      event(now, {
        hoursAgo: 40 + index * 9,
        action: 'sitemap.refreshed',
        description: 'The sitemap was refreshed',
        actor: nightly,
        executor: worker,
        targets: [site],
        context: { ip: '', userAgent: '', client: undefined },
      }),
    ),
    event(now, { hoursAgo: 2, action: 'article.updated', description: 'Another tenant', tenant: { id: 'biz_cedar', name: 'Cedar Press' } }),
  ];
}
