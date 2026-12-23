import type { AuditEvent } from '@logbird/sdk/read';
import { type Evidence, type EvidenceRef, eventRef, recordKey, type RecordRef, sameRecord, type Settlement } from './evidence';

export interface CauseChain {
  event: EvidenceRef;
  /** The stated ancestors, nearest first, through `context.parentEventId`. */
  causes: readonly EvidenceRef[];
  /** Why the chain stops. */
  end:
    | { kind: 'no_parent_stated'; eventId: string }
    /** Not stored, or outside the scope: Logbird answers both the same way. */
    | { kind: 'parent_unavailable'; eventId: string }
    | { kind: 'parent_not_read'; eventId: string }
    | { kind: 'cycle'; eventId: string };
  /** Every event that names this one, directly or through others, as its cause. */
  effects: readonly { event: EvidenceRef; causedBy: string; depth: number }[];
  /** Events whose own effects were not completely read, so `effects` may be missing some. */
  effectsNotRead: readonly string[];
}

function required(evidence: Evidence, eventId: string): AuditEvent {
  const event = evidence.events.get(eventId);
  if (!event) throw new RangeError(`Event ${eventId} is not in the evidence`);
  return event;
}

/** What caused an event and what it caused, only as events state it. Time order and shared operations add no link. */
export function traceCause(evidence: Evidence, eventId: string): CauseChain {
  let current = required(evidence, eventId);
  const causes: EvidenceRef[] = [];
  const above = new Set([eventId]);
  let end: CauseChain['end'] | undefined;
  while (!end) {
    const parentId = current.context.parentEventId;
    const parent = evidence.events.get(parentId);
    if (!parentId) end = { kind: 'no_parent_stated', eventId: current.id };
    else if (above.has(parentId)) end = { kind: 'cycle', eventId: parentId };
    else if (!parent) end = { kind: evidence.unavailable.includes(parentId) ? 'parent_unavailable' : 'parent_not_read', eventId: parentId };
    else {
      causes.push(eventRef(evidence, parentId));
      above.add(parentId);
      current = parent;
    }
  }

  const byParent = new Map<string, string[]>();
  for (const event of evidence.events.values()) {
    const parentId = event.context.parentEventId;
    if (parentId) byParent.set(parentId, [...(byParent.get(parentId) ?? []), event.id]);
  }
  const effects: CauseChain['effects'][number][] = [];
  const seen = new Set([eventId]);
  let level = [eventId];
  for (let depth = 1; level.length; depth++) {
    const next: string[] = [];
    for (const causedBy of level) {
      for (const child of byParent.get(causedBy) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        next.push(child);
        effects.push({ event: eventRef(evidence, child), causedBy, depth });
      }
    }
    level = next;
  }
  const childrenRead = new Set(evidence.reads.flatMap((read) => (read.complete && read.selector.kind === 'children' ? read.selector.parentIds : [])));
  return { event: eventRef(evidence, eventId), causes, end, effects, effectsNotRead: [...seen].filter((id) => !childrenRead.has(id)) };
}

export interface AffectedRecord {
  record: RecordRef;
  links: readonly {
    /** `itself` and `caused` are stated. `same_operation` shares an operation id: related work, not an effect. */
    relation: 'itself' | 'caused' | 'same_operation';
    event: EvidenceRef;
    /** What the event states about this record. `named`: it is a target, and no change to it is stated. */
    effect: Settlement | 'named';
  }[];
}
export interface Impact {
  records: readonly AffectedRecord[];
  effectsNotRead: readonly string[];
  /** False when the operation was not completely read. Null when the event names no operation. */
  operationRead: boolean | null;
}

/** The records an event, its stated effects and its operation touched, each with how it is related and what is stated. */
export function affectedRecords(evidence: Evidence, eventId: string): Impact {
  const start = required(evidence, eventId);
  const chain = traceCause(evidence, eventId);
  const operationId = start.context.operationId;
  const relations = new Map<string, AffectedRecord['links'][number]['relation']>([[eventId, 'itself']]);
  for (const { event } of chain.effects) if (event.kind === 'event') relations.set(event.eventId, 'caused');
  if (operationId)
    for (const event of evidence.events.values())
      if (event.context.operationId === operationId && !relations.has(event.id)) relations.set(event.id, 'same_operation');

  const records = new Map<string, { record: RecordRef; links: AffectedRecord['links'][number][] }>();
  for (const [id, relation] of relations) {
    const facts = evidence.facts.filter((fact) => fact.eventId === id);
    for (const { type, id: targetId } of required(evidence, id).targets) {
      const record = { type, id: targetId };
      const entry = records.get(recordKey(record)) ?? { record, links: [] };
      records.set(recordKey(record), entry);
      const effects = new Set(facts.filter((fact) => sameRecord(fact.record, record)).map((fact) => fact.settlement));
      for (const effect of effects.size ? effects : (['named'] as const)) entry.links.push({ relation, event: eventRef(evidence, id), effect });
    }
  }
  return {
    records: [...records.values()],
    effectsNotRead: chain.effectsNotRead,
    operationRead: operationId
      ? evidence.reads.some((read) => read.complete && read.selector.kind === 'operation' && read.selector.operationId === operationId)
      : null,
  };
}
