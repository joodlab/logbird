import type { AuditEvent } from '@logbird/sdk/read';
import type { ChangeFact, Settlement } from './evidence';
import { isHidden } from './values';

/**
 * Reads commit statements a producer put in the event's `metadata.commit`:
 *
 * ```jsonc
 * "commit": {
 *   "record": { "type": "booking", "id": "bkg_501" },
 *   "state": "committed",          // committed | not_committed | rolled_back | unknown
 *   "at": "2026-11-02T09:00:00.000Z",
 *   "version": 4, "previousVersion": 3,
 *   "effect": "update",            // create | update | delete
 *   "changesComplete": true,
 *   "omittedMeansNotSet": true
 * }
 * ```
 *
 * One event describes one record; group the events of one transaction with `context.operationId`. This is a convention
 * of this package, not of Logbird: write your own `Interpret` when your events state commits in another way. `changeAttribution` reads this
 * convention too, together with the record and commit stated on each change.
 */
export function commitMetadata(event: AuditEvent): readonly ChangeFact[] | null {
  const sent = (name: string) => {
    const key = `metadata.commit.${name}`;
    return Object.hasOwn(event.attributes, key) ? event.attributes[key] : undefined;
  };
  // A redacted statement states nothing.
  const read = (name: string) => {
    const text = sent(name);
    return text === undefined || isHidden(text) ? undefined : text;
  };
  const type = read('record.type');
  const id = read('record.id');
  const settlement = read('state');
  if (type === undefined || id === undefined || settlement === undefined) return null;
  // createEvidence checks these two against the allowed words.
  const effect = (read('effect') ?? (sent('effect') === undefined ? undefined : 'unknown')) as ChangeFact['effect'];
  const at = read('at');
  const version = read('version');
  const previousVersion = read('previousVersion');
  return [
    {
      record: { type, id },
      settlement: settlement as Settlement,
      statedBy: 'metadata.commit',
      changes: 'all',
      changesComplete: read('changesComplete') === 'true',
      omittedMeansNotSet: read('omittedMeansNotSet') === 'true',
      ...(effect === undefined ? {} : { effect }),
      ...(at === undefined ? {} : { at }),
      ...(version === undefined ? {} : { version }),
      ...(previousVersion === undefined ? {} : { previousVersion }),
    },
  ];
}
