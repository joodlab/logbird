import { type Evidence, type EvidenceRef, eventRef, type RecordRef } from './evidence';
import { fieldOf, type FieldState, type RecordState, reconstruct, type StateAt, type StateOptions } from './state';
import { sameValue } from './values';
import { ancestry, versionGraph } from './versions';

export interface FieldComparison {
  field: string;
  /** `undetermined` whenever either side is not established: two hidden values may or may not be equal. */
  result: 'same' | 'different' | 'undetermined';
  from: FieldState;
  to: FieldState;
  /** The commits between the two that list this field, oldest first. A field can change and change back. */
  changedBy: readonly { version: string; evidence: readonly EvidenceRef[] }[];
}
export interface RecordComparison {
  from: RecordState;
  to: RecordState;
  /** How the two versions are linked by commit statements. `unlinked`: `changedBy` cannot be complete. */
  link: 'same_version' | 'forward' | 'backward' | 'unlinked';
  fields: readonly FieldComparison[];
  /** Whether fields that neither state names are known to be unset in both. */
  otherFields: 'not_set' | 'unknown';
}

export function compareRecord(evidence: Evidence, record: RecordRef, from: StateAt, to: StateAt, options: StateOptions = {}): RecordComparison {
  const a = reconstruct(evidence, record, from, options);
  const b = reconstruct(evidence, record, to, options);
  const graph = versionGraph(evidence, record);
  const between = (older: string | null, newer: string | null) => {
    if (newer === null) return undefined;
    const { path, missing, cycle } = ancestry(graph, newer);
    // From before an established creation, every version up to the newer one lies between.
    if (older === null) return missing === null && !cycle ? path : undefined;
    const at = path.findIndex((node) => node.version === older);
    return at < 0 ? undefined : path.slice(at + 1);
  };
  const forward = a.version !== null || a.existence === 'not_created' ? between(a.version, b.version) : undefined;
  const backward = b.version !== null || b.existence === 'not_created' ? between(b.version, a.version) : undefined;
  const steps = forward ?? backward ?? [];
  const names = new Set([...a.fields, ...b.fields].map((state) => state.field));
  const fields = [...names].sort().map((field): FieldComparison => {
    const left = fieldOf(a, field);
    const right = fieldOf(b, field);
    const known = left.status === 'known' && right.status === 'known';
    return {
      field,
      result: known ? (sameValue(left.value, right.value) ? 'same' : 'different') : 'undetermined',
      from: left,
      to: right,
      changedBy: steps.flatMap((node) => {
        const refs = node.facts.flatMap((fact) =>
          fact.changes
            .filter((change) => change.field === field)
            .map((change) => eventRef(evidence, fact.eventId, { index: change.index, side: 'after' })),
        );
        return refs.length ? [{ version: node.version, evidence: refs }] : [];
      }),
    };
  });
  const same = a.version !== null && a.version === b.version;
  return {
    from: a,
    to: b,
    link: same ? 'same_version' : forward ? 'forward' : backward ? 'backward' : 'unlinked',
    fields,
    otherFields: a.otherFields === 'not_set' && b.otherFields === 'not_set' ? 'not_set' : 'unknown',
  };
}
