import type { AuditEvent } from '@logbird/sdk/read';
import { commitMetadata } from './commit-metadata';
import { type ChangeFact, namedRecords, type RecordRef, sameRecord, type Settlement } from './evidence';
import { isHidden } from './values';

interface Statement {
  record?: RecordRef;
  version?: string;
  state?: Settlement;
  commitId?: string;
}

/** What one change states about itself. A redacted id or version states nothing. */
function statedOn({ record, commit }: AuditEvent['changes'][number]): Statement {
  const statement: Statement = {};
  if (record && !isHidden(record.type) && !isHidden(record.id)) {
    statement.record = { type: record.type, id: record.id };
    if (record.version !== undefined && !isHidden(record.version)) statement.version = record.version;
  }
  if (commit) {
    statement.state = commit.state;
    if (commit.id !== undefined && !isHidden(commit.id)) statement.commitId = commit.id;
  }
  return statement;
}

/** `rolled_back` is one way of not being committed; any other two states differ. */
const outcomeOf = (state: Settlement) => (state === 'rolled_back' ? 'not_committed' : state);
const contradicts = (change: Statement, whole: ChangeFact) =>
  (change.record !== undefined && !sameRecord(change.record, whole.record)) ||
  (change.version !== undefined && whole.version !== undefined && change.version !== whole.version) ||
  (change.state !== undefined && outcomeOf(change.state) !== outcomeOf(whole.settlement));

/**
 * Reads the record and commit stated on each change (`changes[].record`, `changes[].commit`), for events that change
 * several records or state a commit per change. Each change counts only for what it states itself:
 *
 * - Record and commit state: a fact about that record, at the stated version.
 * - Record alone: the record is known, whether the change reached it is not.
 * - Commit alone, or nothing: a possible change to every record the event names, unless it states a rollback.
 *
 * These fields hold no previous version, commit time, effect or claim to list every change, so none is assumed. An
 * event can add them in `metadata.commit` (see `commitMetadata`), which speaks for all its changes and one version. Where a change and
 * `metadata.commit` disagree the change is `conflicting` for both records, and `metadata.commit` is used for no change.
 *
 * Returns null when the event states neither, so that your own interpreter can follow: `changeAttribution(event) ?? mine(event)`.
 */
export function changeAttribution(event: AuditEvent): readonly ChangeFact[] | null {
  const whole = commitMetadata(event);
  const stated = event.changes.map(statedOn);
  if (stated.every(({ record, state }) => !record && !state)) return whole;

  const wholeEvent = whole?.[0];
  const disputed = stated.map((change) => wholeEvent !== undefined && contradicts(change, wholeEvent));
  const shared = disputed.includes(true) ? undefined : wholeEvent;
  // One version of one record is one commit, so an id stated on some of its changes holds for the others.
  const [commitId, ...otherIds] = new Set(stated.flatMap((change) => change.commitId ?? []));
  const sharedId = shared?.version !== undefined && commitId !== undefined && !otherIds.length ? { commitId } : {};
  const facts = new Map<string, Omit<ChangeFact, 'changes'> & { changes: { index: number }[] }>();
  for (const [index, change] of stated.entries()) {
    const own = { ...(shared && { record: shared.record, version: shared.version, state: shared.settlement }), ...sharedId, ...change };
    let settlement: Settlement = 'unknown';
    let records = own.record ? [own.record] : namedRecords(event);
    if (disputed[index] && wholeEvent) {
      settlement = 'conflicting';
      records = own.record && !sameRecord(own.record, wholeEvent.record) ? [own.record, wholeEvent.record] : [wholeEvent.record];
    } else if (own.state && (own.record || own.state === 'rolled_back')) settlement = own.state;
    const fact = {
      settlement,
      statedBy: own.record || own.state ? (wholeEvent ? 'changes[] and metadata.commit' : 'changes[]') : null,
      effect: 'unknown' as const,
      ...(own.version === undefined ? {} : { version: own.version }),
      ...(own.commitId === undefined ? {} : { commitId: own.commitId }),
      ...(shared?.omittedMeansNotSet ? { omittedMeansNotSet: true } : {}),
    };
    for (const record of records) {
      const key = JSON.stringify([record.type, record.id, fact]);
      const group = facts.get(key) ?? { record, ...fact, changes: [] };
      facts.set(key, group);
      group.changes.push({ index });
    }
  }
  const [only, ...others] = facts.values();
  // The rest of metadata.commit describes one commit of one record. It holds only when every change belongs to it.
  return shared && only && !others.length ? [{ ...shared, ...only, effect: shared.effect ?? 'update' }] : [...facts.values()];
}
