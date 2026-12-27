import type { AuditEvent } from '@logbird/sdk/read';

export type Mask = 'ip' | 'user_agent' | 'actor_email';
export const MASKS: readonly Mask[] = ['ip', 'user_agent', 'actor_email'];
/** The read scope of Logbird's viewer tokens (checked against the contract in scope.test.ts). */
export interface ReadScope {
  tenantId: string;
  target?: { type: string; id: string };
  actionPrefixes?: string[];
  mask?: Mask[];
}

const refuse = (message: string): never => {
  throw new TypeError(`Logbird scope: ${message}`);
};
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (field: string, value: unknown): string =>
  typeof value === 'string' && value.trim() ? value : refuse(`\`${field}\` must be a non-empty string.`);
function onlyKeys(value: Record<string, unknown>, keys: readonly string[], where: string) {
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  // A misspelled limit would otherwise be ignored and widen the read.
  if (unknown !== undefined) refuse(`${where} has an unknown key \`${unknown}\`.`);
}

/** Reads a scope. All masks apply unless `mask` names fewer; `"mask": []` turns them off. */
export function parseScope(value: unknown): ReadScope {
  if (!isObject(value)) return refuse('expected an object with a `tenantId`.');
  onlyKeys(value, ['tenantId', 'target', 'actionPrefixes', 'mask'], 'the scope');
  const scope: ReadScope = { tenantId: text('tenantId', value.tenantId) };
  if (value.target !== undefined) {
    if (!isObject(value.target)) return refuse('`target` must be an object with a `type` and an `id`.');
    onlyKeys(value.target, ['type', 'id'], '`target`');
    scope.target = { type: text('target.type', value.target.type), id: text('target.id', value.target.id) };
  }
  if (value.actionPrefixes !== undefined) {
    if (!Array.isArray(value.actionPrefixes) || !value.actionPrefixes.length) return refuse('`actionPrefixes` must be a non-empty list.');
    scope.actionPrefixes = value.actionPrefixes.map((prefix) => text('actionPrefixes', prefix));
  }
  const mask = value.mask ?? MASKS;
  if (!Array.isArray(mask) || mask.some((name) => !MASKS.includes(name as Mask))) return refuse(`\`mask\` may hold ${MASKS.join(', ')}.`);
  if (mask.length) scope.mask = [...new Set(mask as Mask[])];
  return scope;
}

const sorted = (values: readonly string[] | undefined) => JSON.stringify([...(values ?? [])].sort());
export const sameScope = (a: ReadScope, b: ReadScope) =>
  a.tenantId === b.tenantId &&
  a.target?.type === b.target?.type &&
  a.target?.id === b.target?.id &&
  sorted(a.actionPrefixes) === sorted(b.actionPrefixes) &&
  sorted(a.mask) === sorted(b.mask);

/**
 * Whether an event is inside the scope with its masks applied. Logbird enforces both; this second check stops an
 * answer from a misconfigured proxy or cache from reaching the model.
 */
export function insideScope(event: AuditEvent, scope: ReadScope): boolean {
  const { mask = [], target, actionPrefixes } = scope;
  return (
    event.tenant?.id === scope.tenantId &&
    (!target || event.targets.some(({ type, id }) => type === target.type && id === target.id)) &&
    (!actionPrefixes || actionPrefixes.some((prefix) => event.action.startsWith(prefix))) &&
    (!mask.includes('ip') || (event.context.ip === '' && event.context.geo === undefined)) &&
    (!mask.includes('user_agent') || (event.context.userAgent === '' && event.context.client === undefined)) &&
    (!mask.includes('actor_email') || !event.actor?.email || event.actor.email.startsWith('masked:'))
  );
}
