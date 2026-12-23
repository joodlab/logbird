import type { EventInput } from '@logbird/sdk';
import type { AuditEvent } from '@logbird/sdk/read';

const flatten = (value: unknown, path: string): [string, string][] =>
  value !== null && typeof value === 'object'
    ? Object.entries(value).flatMap(([key, item]) => flatten(item, `${path}.${key}`))
    : [[path, String(value)]];
const side = (value: unknown) =>
  value === undefined
    ? { text: '', kind: 'absent' as const }
    : { text: String(value), kind: typeof value === 'number' ? ('number' as const) : ('string' as const) };

const text = (value: string | number | null | undefined) => String(value ?? '');

/** A sent event as Logbird returns it: the parts these checks read back. */
export function stored(sent: EventInput): AuditEvent {
  const at = new Date(sent.occurredAt ?? Date.now()).toISOString();
  const { actor, executor, tenant, context } = sent;
  return {
    id: sent.id ?? '',
    projectId: 'prj_fictional',
    timestamp: at,
    receivedAt: at,
    environment: 'production',
    action: sent.action,
    category: sent.action.split('.')[0] ?? '',
    outcome: sent.outcome ?? 'success',
    severity: 'info',
    description: '',
    actor: actor ? { type: text(actor.type), id: text(actor.id), name: text(actor.name), email: '' } : null,
    impersonator: null,
    executor: executor
      ? { type: text(executor.type), id: text(executor.id), name: text(executor.name), jobId: text(executor.jobId), attempt: executor.attempt ?? 0 }
      : null,
    tenant: tenant ? { id: text(tenant.id), name: '' } : null,
    source: null,
    targets: (sent.targets ?? []).map(({ type, id }) => ({ type: text(type), id: text(id), name: '' })),
    changes: (sent.changes ?? []).map(({ field, before, after }) => ({
      field,
      before: side(before).text,
      after: side(after).text,
      beforeKind: side(before).kind,
      afterKind: side(after).kind,
    })),
    context: {
      operationId: text(context?.operationId),
      parentEventId: text(context?.parentEventId),
      requestId: '',
      traceId: text(context?.traceId),
      ip: '',
      userAgent: '',
    },
    attributes: Object.fromEntries(flatten(sent.metadata ?? {}, 'metadata')),
    conformance: 0,
    schemaVersion: '',
    sdk: '',
  };
}
