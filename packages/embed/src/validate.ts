import type { AuditEvent, EventDetail, HistoryHorizon, SearchResponse } from '@logbird/sdk/read';

// The parts of an answer the kit reads. validate.test.ts holds them against the schemas in packages/contracts.
type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const hasText = (value: unknown, ...fields: string[]): value is Fields =>
  isObject(value) && fields.every((field) => typeof value[field] === 'string');
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const isListOf = (value: unknown, accept: (item: unknown) => boolean) => Array.isArray(value) && value.every(accept);

const isInstant = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));

function isEvent(value: unknown): value is AuditEvent {
  return (
    hasText(value, 'id', 'timestamp', 'receivedAt', 'action', 'outcome', 'description') &&
    isInstant(value.timestamp) &&
    (value.actor === null || hasText(value.actor, 'type', 'id', 'name', 'email')) &&
    (value.impersonator === null || hasText(value.impersonator, 'id', 'name')) &&
    (value.executor === null || hasText(value.executor, 'type', 'id', 'name')) &&
    isListOf(value.targets, (target) => hasText(target, 'type', 'id', 'name')) &&
    isListOf(value.changes, (change) => hasText(change, 'field', 'before', 'after')) &&
    hasText(value.context, 'operationId', 'parentEventId', 'ip', 'userAgent') &&
    isObject(value.attributes)
  );
}

export function isPage(value: unknown): value is SearchResponse {
  return (
    isObject(value) &&
    isListOf(value.data, isEvent) &&
    (value.nextCursor === null || (typeof value.nextCursor === 'string' && value.nextCursor !== '')) &&
    isCount(value.total) &&
    (value.totalExact === undefined || typeof value.totalExact === 'boolean')
  );
}

export const isDetail = (value: unknown): value is EventDetail =>
  isObject(value) && isEvent(value.event) && isListOf(value.parents, isEvent) && isCount(value.childCount) && isCount(value.operationSize);

export const isHorizon = (value: unknown): value is HistoryHorizon =>
  isObject(value) && isCount(value.retentionDays) && (value.oldestEventAt === null || isInstant(value.oldestEventAt));
