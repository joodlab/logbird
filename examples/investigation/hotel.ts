import type { RecordRef, Scope, Value } from '@logbird/investigation';
import type { ApplyOutcome, CurrentRecord, RecoveryHost } from '@logbird/investigation/recovery';
import type { EventInput } from '@logbird/sdk';

type Stored = CurrentRecord & { tenant: string; invoiced: boolean };
export interface Staff {
  id: string;
  tenant: string;
  roles: readonly ('recover' | 'approve')[];
}
interface Approval {
  by: Staff;
  digest: string;
  acceptedConflicts: readonly string[];
}

const number = (value: number): Value => ({ kind: 'number', text: String(value) });
const string = (text: string): Value => ({ kind: 'string', text });

/**
 * Harbor House's own booking system: a store in memory, its permissions, its approvals and its rules. Logbird and the
 * investigation package never write to it; every recovery decision below is this application's.
 */
export function hotel(scope: Scope, record: (event: EventInput) => Promise<void>) {
  const records = new Map<string, Stored>([
    [
      'booking:bkg_501',
      {
        tenant: scope.tenant,
        invoiced: false,
        version: '3',
        fields: { status: string('confirmed'), nights: number(3), total: number(54), note: string('Arrives after 22:00') },
      },
    ],
    [
      'booking:bkg_502',
      { tenant: scope.tenant, invoiced: true, version: '3', fields: { status: string('confirmed'), nights: number(2), total: number(30) } },
    ],
    ['room_block:blk_7', { tenant: scope.tenant, invoiced: false, version: '2', fields: { held: number(6), floor: number(2) } }],
    [
      'folio:fol_31',
      { tenant: scope.tenant, invoiced: false, version: '7', fields: { status: string('in_house'), balance: number(12), guarantee: string('none') } },
    ],
  ]);
  const approvals = new Map<string, Approval>();
  let failNextWrite = false;
  const find = (tenant: string, target: RecordRef) => {
    const stored = records.get(`${target.type}:${target.id}`);
    return stored?.tenant === tenant ? stored : undefined;
  };

  const host: RecoveryHost<Staff, string> = {
    async authorize({ principal, plan }) {
      const allowed = principal.tenant === plan.scope.tenant && principal.roles.includes('recover');
      return allowed ? { allowed } : { allowed, reason: `${principal.id} may not recover records here` };
    },
    async readCurrent(plan) {
      const stored = find(plan.scope.tenant, plan.record);
      return stored ? { version: stored.version, fields: { ...stored.fields } } : null;
    },
    async validate({ plan }) {
      return find(plan.scope.tenant, plan.record)?.invoiced ? ['An invoice was issued for this total: issue a credit note instead'] : [];
    },
    async verifyApproval({ principal, approval, digest, acceptedConflicts }) {
      const given = approvals.get(approval);
      if (!given || given.digest !== digest) return { allowed: false, reason: 'No approval for this plan' };
      if (given.by.id === principal.id) return { allowed: false, reason: 'Someone else has to approve' };
      const covered = acceptedConflicts.every((id) => given.acceptedConflicts.includes(id));
      return covered ? { allowed: true } : { allowed: false, reason: 'The approval does not cover every accepted conflict' };
    },
    async apply({ principal, record: target, expectedVersion, steps, idempotencyKey }): Promise<ApplyOutcome> {
      const stored = find(scope.tenant, target);
      if (!stored) return { status: 'not_committed', reason: 'The record is gone' };
      // The compare and the write have no await between them, as they would share one database transaction.
      if (stored.version !== expectedVersion) return { status: 'version_changed', version: stored.version };
      const fields = { ...stored.fields };
      for (const step of steps) fields[step.field] = step.to;
      if (failNextWrite) {
        failNextWrite = false;
        return { status: 'not_committed', reason: 'The transaction was rolled back' };
      }
      const version = String(Number(expectedVersion) + 1);
      records.set(`${target.type}:${target.id}`, { ...stored, version, fields });
      // A real store writes this event to an outbox in the same transaction. If sending it fails here, the record is
      // already changed, and the recovery correctly reports an unknown outcome.
      await record({
        id: `evt_recovery_${idempotencyKey.slice(0, 24)}`,
        action: `${target.type}.recovered`,
        outcome: 'success',
        occurredAt: new Date().toISOString(),
        tenant: { id: scope.tenant },
        actor: { type: 'user', id: principal.id },
        targets: [{ ...target }],
        changes: steps.map((step) => ({ field: step.field, before: plain(step.from), after: plain(step.to) })),
        metadata: {
          recovery: { plan: idempotencyKey },
          commit: {
            record: target,
            state: 'committed',
            at: new Date().toISOString(),
            version,
            previousVersion: expectedVersion,
            changesComplete: true,
            omittedMeansNotSet: true,
          },
        },
      });
      return { status: 'committed', version };
    },
  };
  return {
    host,
    current(target: RecordRef): CurrentRecord {
      const stored = find(scope.tenant, target);
      if (!stored) throw new Error('No such record');
      return { version: stored.version, fields: { ...stored.fields } };
    },
    approve(by: Staff, digest: string, acceptedConflicts: readonly string[] = []) {
      if (!by.roles.includes('approve')) throw new Error(`${by.id} may not approve`);
      const id = `apr_${approvals.size + 1}`;
      approvals.set(id, { by, digest, acceptedConflicts });
      return id;
    },
    failNextWrite() {
      failNextWrite = true;
    },
  };
}

/** A value as the event document holds it. An omitted side means "not set", as this producer declares. */
function plain(value: Value): unknown {
  if (value.kind === 'not_set') return undefined;
  if (value.kind === 'null') return null;
  return value.kind === 'string' ? value.text : JSON.parse(value.text);
}
