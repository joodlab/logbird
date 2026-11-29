import type { EventInput } from './index';

/**
 * A note about an event the SDK still sends as given. Every warning has a stable `code` and the `field` it is about;
 * `onWarning` on the client receives them.
 */
export type LogbirdWarning =
  | {
      /** A party id or target type may be indexed differently (whitespace, length, lone surrogates, over 64 targets). */
      code: 'party_id_normalization';
      field: 'actor.id' | 'impersonator.id' | 'executor.id' | 'tenant.id' | 'targets' | `targets[${number}].id` | `targets[${number}].type`;
    }
  | {
      /** `changesBetween` found `count` differences and kept the first `limit`. */
      code: 'changes_truncated';
      field: 'changes';
      count: number;
      limit: number;
      /** The records were larger than `changesBetween` copies (100,000 values): `count` is a lower bound. */
      incomplete?: true;
    }
  | {
      /** A typed audit (`typedAudit`) was called with an action its catalogue does not define. */
      code: 'action_unknown';
      field: 'action';
      action: string;
    }
  | {
      /** A typed audit event lacks target types its catalogue entry requires. */
      code: 'action_targets_missing';
      field: 'targets';
      action: string;
      missing: string[];
    }
  | {
      /** A typed audit event carries target types its catalogue entry does not declare. */
      code: 'action_targets_unexpected';
      field: 'targets';
      action: string;
      unexpected: string[];
    }
  | {
      /** A `context.geo` field the server would refuse was left out of the event (the rest was sent). */
      code: 'geo_invalid';
      field: 'context.geo' | 'context.geo.country' | 'context.geo.region' | 'context.geo.city';
    }
  | {
      /** A typed audit event for an action declared with `changes: true` has no changes. */
      code: 'action_changes_missing';
      field: 'changes';
      action: string;
    };

function needsWarning(value: unknown, limit: number): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed !== value || trimmed.length > limit || /[\uD800-\uDFFF]/u.test(value);
}

export function* partyWarnings(event: EventInput): Generator<LogbirdWarning> {
  const parties = ['actor', 'impersonator', 'executor', 'tenant'] as const;
  for (const party of parties) {
    if (needsWarning(event[party]?.id, 256)) yield { code: 'party_id_normalization', field: `${party}.id` };
  }
  if (!Array.isArray(event.targets)) return;
  for (const [index, target] of event.targets.entries()) {
    if (needsWarning(target?.id, 256)) yield { code: 'party_id_normalization', field: `targets[${index}].id` };
    if (needsWarning(target?.type, 64)) yield { code: 'party_id_normalization', field: `targets[${index}].type` };
  }
  if (event.targets.length > 64) yield { code: 'party_id_normalization', field: 'targets' };
}
