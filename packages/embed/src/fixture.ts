import type { AuditEvent, SearchResponse } from '@logbird/sdk/read';
import type { ReadScope, ViewerClient, ViewerToken } from './client';

/** Shared by the tests. Fictional, and not part of the built package. */
export function auditEvent(id: string, given: Partial<Omit<AuditEvent, 'context'>> & { context?: Partial<AuditEvent['context']> } = {}): AuditEvent {
  return {
    id,
    projectId: 'prj_1',
    timestamp: '2026-11-10T10:00:00.000Z',
    receivedAt: '2026-11-10T10:00:00.000Z',
    environment: 'production',
    action: 'article.updated',
    category: 'article',
    outcome: 'success',
    severity: 'info',
    description: `Event ${id}`,
    actor: { type: 'user', id: 'usr_1', name: 'Lina Haddad', email: 'lina@example.invalid' },
    impersonator: null,
    executor: null,
    tenant: { id: 'biz_1', name: 'Atlas Media' },
    source: null,
    targets: [{ type: 'article', id: 'art_1', name: 'Spring guide' }],
    changes: [],
    attributes: {},
    conformance: 100,
    schemaVersion: '1',
    sdk: '',
    ...given,
    context: { operationId: '', parentEventId: '', requestId: '', traceId: '', ip: '', userAgent: '', ...given.context },
  };
}

export const range = { from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
export const page = (ids: string[], given: Partial<SearchResponse> = {}): SearchResponse => ({
  data: ids.map((id) => auditEvent(id)),
  nextCursor: null,
  total: ids.length,
  totalExact: true,
  range,
  tookMs: 1,
  ...given,
});

export const viewerToken = (scope: ReadScope = { tenantId: 'biz_1' }, name = 'a', lifetimeMs = 900_000): ViewerToken => ({
  token: `lbv1.${name}.mac`,
  expiresAt: new Date(Date.now() + lifetimeMs).toISOString(),
  scope,
});

export const fakeClient = (given: Partial<ViewerClient> = {}): ViewerClient => ({
  search: () => Promise.resolve(page([])),
  event: () => Promise.resolve(null),
  horizon: () => Promise.resolve({ retentionDays: 90, oldestEventAt: range.from }),
  scope: () => ({ tenantId: 'biz_1' }),
  ...given,
});
