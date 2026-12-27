import { createHash } from 'node:crypto';
import { type Evidence, type EvidenceRef, eventRef, type RecordRef, type Scope } from './evidence';
import { fieldOf, type FieldState, reconstruct, type StateAt, type StateOptions } from './state';
import { canonical, sameValue, type Value } from './values';
import { ancestry, nodeRefs, versionGraph } from './versions';

/** The record as the application's own store holds it now. */
export interface CurrentRecord {
  version: string;
  /** A field that is not listed is not set. */
  fields: Readonly<Record<string, Value>>;
}

export interface RecoveryStep {
  field: string;
  from: Value;
  to: Value;
  /** What establishes the value to restore. */
  evidence: readonly EvidenceRef[];
}
/** Something the plan would override or cannot rule out. */
export interface RecoveryConflict {
  id: string;
  /**
   * True: an approver may accept it by id. False: the evidence does not say, or contradicts itself about, what happened
   * to the field, and no approval replaces that. The plan is not applied until better evidence settles it.
   */
  acceptable: boolean;
  kind:
    /** A version this plan does not reverse also changed the field, and is not known to precede the restored one. */
    | 'later_change'
    /** The store's version is not in the evidence, or is not linked to the version to restore. */
    | 'history_not_linked'
    /** A version in between does not say that it lists all its changes. */
    | 'changes_incomplete'
    /** The store does not hold what the history says it should. */
    | 'store_differs_from_history'
    /** A change of the field that may have reached the record, and nothing settles whether or as which version. */
    | 'unplaced_change'
    /** Statements about a version's change of the field cannot all be true. */
    | 'statements_conflict';
  field?: string;
  version?: string;
  evidence: readonly EvidenceRef[];
}
export interface RecoveryPlan {
  record: RecordRef;
  scope: Scope;
  /** The versions whose effect the plan reverses. */
  reverses: readonly string[];
  restoreTo: StateAt;
  /** The version the fields are restored from. Null when it could not be established. */
  restoreVersion: string | null;
  /** The store must still hold this version when the plan is applied. */
  expectedVersion: string;
  steps: readonly RecoveryStep[];
  /** Fields that cannot be restored because their earlier value is not established. A plan with any is not applied. */
  blocked: readonly { field: string; because: FieldState }[];
  conflicts: readonly RecoveryConflict[];
  /** SHA-256 over everything above. An approval is for exactly this plan. */
  digest: string;
}

export interface PlanRequest extends StateOptions {
  evidence: Evidence;
  record: RecordRef;
  reverses: readonly string[];
  /** Usually the version before the first one reversed. */
  restoreTo: StateAt;
  /** Read from the application's store, after its own authorization. */
  current: CurrentRecord;
  /** Defaults to the fields the reversed versions changed. */
  fields?: readonly string[];
}

/**
 * Plans to set chosen fields of one record back to established earlier values, as a new version. Pure: it reads and
 * writes nothing. Values that are hidden, unconfirmed, conflicting or unknown are never filled in.
 */
export function planRecovery(request: PlanRequest): RecoveryPlan {
  const { evidence, record, reverses, restoreTo, current } = request;
  const graph = versionGraph(evidence, record);
  const target = reconstruct(evidence, record, restoreTo, request);
  const reversed = reverses.map((version) => {
    const node = graph.nodes.get(version);
    if (!node?.facts.length) throw new RangeError(`No commit statement in the evidence for version ${version}`);
    return node;
  });
  if (!reversed.length) throw new TypeError('A recovery names the versions it reverses');
  if (target.existence !== 'exists') throw new RangeError('The record is not established to exist there; this plan only restores fields');

  const { path, missing } = ancestry(graph, current.version);
  const start = target.version === null ? -1 : path.findIndex((node) => node.version === target.version);
  const restored = new Set(target.version === null ? [] : ancestry(graph, target.version).path);
  const between = start < 0 ? [] : path.slice(start + 1);
  for (const node of reversed)
    if (start >= 0 && !between.includes(node))
      throw new RangeError(`Version ${node.version} does not lie between the version to restore and the current one`);

  const found = new Map<string, RecoveryConflict>();
  const conflict = (kind: RecoveryConflict['kind'], evidenceRefs: readonly EvidenceRef[], about: { field?: string; version?: string } = {}) => {
    const id = [kind, about.version, about.field].filter((part) => part !== undefined).join(':');
    const acceptable = kind !== 'unplaced_change' && kind !== 'statements_conflict';
    found.set(id, { id, acceptable, kind, ...about, evidence: evidenceRefs });
  };
  if (start < 0)
    conflict('history_not_linked', path.at(0) ? nodeRefs(evidence, path[0] as (typeof path)[number]) : [], { version: missing ?? current.version });
  for (const node of between)
    if (!node.facts.every((fact) => fact.changesComplete)) conflict('changes_incomplete', nodeRefs(evidence, node), { version: node.version });

  const names = request.fields ?? [...new Set(reversed.flatMap((node) => node.facts.flatMap((fact) => fact.changes.map((change) => change.field))))];
  const steps: RecoveryStep[] = [];
  const blocked: { field: string; because: FieldState }[] = [];
  const held = graph.nodes.has(current.version) ? reconstruct(evidence, record, { version: current.version }, request) : null;
  for (const field of names) {
    const earlier = fieldOf(target, field);
    if (earlier.status !== 'known') {
      blocked.push({ field, because: earlier });
      continue;
    }
    const from: Value = Object.hasOwn(current.fields, field) ? (current.fields[field] ?? { kind: 'not_set' }) : { kind: 'not_set' };
    if (sameValue(from, earlier.value)) continue;
    steps.push({ field, from, to: earlier.value, evidence: earlier.evidence });

    const mismatched = new Set(
      [...target.gaps, ...(held?.gaps ?? [])].flatMap((gap) => (gap.kind === 'before_mismatch' && gap.field === field ? [gap.version] : [])),
    );
    for (const node of graph.nodes.values()) {
      if (!node.facts.some((fact) => fact.changes.some((change) => change.field === field))) continue;
      const about = { field, version: node.version };
      if (node.conflict || mismatched.has(node.version)) conflict('statements_conflict', nodeRefs(evidence, node), about);
      if (!reversed.includes(node) && !restored.has(node)) conflict('later_change', nodeRefs(evidence, node), about);
    }
    const recorded = held && fieldOf(held, field);
    if (recorded?.status === 'known' && !sameValue(recorded.value, from)) conflict('store_differs_from_history', recorded.evidence, { field });
    for (const fact of graph.unplaced)
      if (fact.changes.some((change) => change.field === field))
        conflict('unplaced_change', [eventRef(evidence, fact.eventId)], { field, version: fact.eventId });
  }
  const plan = {
    record: { type: record.type, id: record.id },
    scope: evidence.scope,
    reverses: [...reverses],
    restoreTo,
    restoreVersion: target.version,
    expectedVersion: current.version,
    steps,
    blocked,
    conflicts: [...found.values()],
  };
  return { ...plan, digest: digestOf(plan) };
}

/** Stable across a JSON round trip and key reordering, as when a plan is stored while it waits for approval. */
const digestOf = ({ record, scope, reverses, restoreTo, restoreVersion, expectedVersion, steps, blocked, conflicts }: Omit<RecoveryPlan, 'digest'>) =>
  createHash('sha256')
    .update(canonical({ record, scope, reverses, restoreTo, restoreVersion, expectedVersion, steps, blocked, conflicts }))
    .digest('hex');

/** What the application's write reports. Anything else, or an error, leaves the outcome unknown. */
export type ApplyOutcome =
  | { status: 'committed'; version: string }
  | { status: 'not_committed'; reason: string }
  | { status: 'version_changed'; version: string };

/**
 * The application's side of a recovery. This package holds no credentials and writes nothing: every read, decision
 * and write goes through these functions, on the application's server.
 */
export interface RecoveryHost<Principal, Approval> {
  /** May this principal see and recover this record? Called before anything is read, and again for `apply`. */
  authorize(request: { principal: Principal; plan: RecoveryPlan; mode: 'dry-run' | 'apply' }): Promise<Decision>;
  /** The record from the application's store, in the plan's tenant. Null when it is gone. */
  readCurrent(plan: RecoveryPlan): Promise<CurrentRecord | null>;
  /** The application's own business rules for the record as it would be. Return every problem. */
  validate(request: { plan: RecoveryPlan; current: CurrentRecord; next: Readonly<Record<string, Value>> }): Promise<readonly string[]>;
  /** Is this approval genuine, given by someone allowed to, and for this digest and these accepted conflicts? */
  verifyApproval(request: { principal: Principal; approval: Approval; digest: string; acceptedConflicts: readonly string[] }): Promise<Decision>;
  /**
   * Writes the steps in one transaction that also checks `expectedVersion`, and records its own audit event. The
   * checks before it are not a lock: only this comparison stops a concurrent edit from being overwritten. Must have no
   * second effect for a `idempotencyKey` it has already committed.
   */
  apply(request: {
    principal: Principal;
    record: RecordRef;
    scope: Scope;
    expectedVersion: string;
    steps: readonly RecoveryStep[];
    idempotencyKey: string;
  }): Promise<ApplyOutcome>;
}
export type Decision = { allowed: true } | { allowed: false; reason: string };

export type RecoveryResult = { mode: 'dry-run' | 'apply'; digest: string } & (
  | { status: 'refused'; stage: 'plan' | 'authorize' | 'current' | 'conflicts' | 'validate' | 'approve'; reasons: readonly string[] }
  /** Every check passed and nothing was written. Applying it still needs an approval. */
  | { status: 'ready'; steps: readonly RecoveryStep[]; unacceptedConflicts: readonly string[] }
  /** The application reported a commit. `readBack` says whether its store then held the restored values. */
  | { status: 'committed'; version: string; readBack: 'matches' | 'differs' | 'failed' }
  | { status: 'not_committed'; reason: string }
  /** The write may or may not have happened. Read the record before trying again. */
  | { status: 'outcome_unknown'; reason: string }
);

export type RecoveryRequest<Principal, Approval> = {
  plan: RecoveryPlan;
  principal: Principal;
  /** Ids of the plan's acceptable conflicts that the approver accepts. */
  acceptedConflicts?: readonly string[];
} & ({ mode?: 'dry-run' } | { mode: 'apply'; approval: Approval });

/**
 * Checks a plan against the application's current state and rules, and with `mode: 'apply'` and a verified approval has
 * the application write it. Without a mode it is a dry run, which never calls `apply`.
 */
export async function executeRecovery<Principal, Approval>(
  host: RecoveryHost<Principal, Approval>,
  request: RecoveryRequest<Principal, Approval>,
): Promise<RecoveryResult> {
  // A private copy: the caller's object cannot change between a check and the write.
  const plan = structuredClone(request.plan);
  const { principal } = request;
  const accepted = [...(request.acceptedConflicts ?? [])];
  const mode = request.mode === 'apply' ? 'apply' : 'dry-run';
  const result = { mode, digest: plan.digest } as const;
  const refuse = (stage: Extract<RecoveryResult, { status: 'refused' }>['stage'], ...reasons: string[]): RecoveryResult => ({
    ...result,
    status: 'refused',
    stage,
    reasons,
  });

  if (digestOf(plan) !== plan.digest) return refuse('plan', 'The plan was changed after it was made');
  if (plan.blocked.length) return refuse('plan', ...plan.blocked.map(({ field, because }) => `${field}: the earlier value is ${because.status}`));
  const unsettled = plan.conflicts.filter((conflict) => !conflict.acceptable);
  if (unsettled.length) return refuse('plan', ...unsettled.map(({ id }) => `${id}: the evidence does not settle what happened`));
  if (!plan.steps.length) return refuse('plan', 'Nothing to restore');

  const authorized = await ask(() => host.authorize({ principal, plan, mode }));
  if (!authorized.allowed) return refuse('authorize', authorized.reason);

  let current: CurrentRecord | null;
  try {
    current = await host.readCurrent(plan);
  } catch {
    return refuse('current', 'The record could not be read');
  }
  if (!current) return refuse('current', 'The record no longer exists');
  if (current.version !== plan.expectedVersion)
    return refuse('current', `The record is at version ${current.version}, not ${plan.expectedVersion}: plan again`);
  const held = current.fields;
  const valueIn = (fields: Readonly<Record<string, Value>>, field: string): Value =>
    Object.hasOwn(fields, field) ? (fields[field] as Value) : { kind: 'not_set' };
  const moved = plan.steps.filter((step) => !sameValue(valueIn(held, step.field), step.from));
  if (moved.length) return refuse('current', ...moved.map((step) => `${step.field} changed since the plan was made`));

  const next: Record<string, Value> = Object.assign(Object.create(null), held);
  for (const step of plan.steps) next[step.field] = step.to;
  let problems: readonly string[];
  try {
    problems = [...(await host.validate({ plan, current, next }))];
  } catch {
    problems = ['Validation failed to run'];
  }
  if (problems.length) return refuse('validate', ...problems);

  const unaccepted = plan.conflicts.map((conflict) => conflict.id).filter((id) => !accepted.includes(id));
  if (request.mode !== 'apply') return { ...result, status: 'ready', steps: plan.steps, unacceptedConflicts: unaccepted };
  if (unaccepted.length) return refuse('conflicts', ...unaccepted);
  const { approval } = request;
  const approved = await ask(() => host.verifyApproval({ principal, approval, digest: plan.digest, acceptedConflicts: accepted }));
  if (!approved.allowed) return refuse('approve', approved.reason);

  let outcome: ApplyOutcome | undefined;
  try {
    const { record, scope, expectedVersion, steps } = plan;
    outcome = await host.apply({ principal, record, scope, expectedVersion, steps, idempotencyKey: plan.digest });
  } catch {
    return { ...result, status: 'outcome_unknown', reason: 'The write failed without saying whether it committed' };
  }
  if (outcome?.status === 'version_changed') return refuse('current', `The record moved to version ${outcome.version} before the write: plan again`);
  if (outcome?.status === 'not_committed') return { ...result, status: 'not_committed', reason: outcome.reason };
  if (outcome?.status !== 'committed' || !outcome.version)
    return { ...result, status: 'outcome_unknown', reason: 'The write gave no usable outcome' };
  return { ...result, status: 'committed', version: outcome.version, readBack: await readBack(host, plan, outcome.version, valueIn) };
}

/** Only an explicit `allowed: true` allows. */
async function ask(decide: () => Promise<Decision>): Promise<Decision> {
  try {
    const decision = await decide();
    if (decision.allowed === true) return decision;
    return { allowed: false, reason: decision.reason || 'Refused' };
  } catch {
    return { allowed: false, reason: 'The check failed to run' };
  }
}

async function readBack(
  host: Pick<RecoveryHost<never, never>, 'readCurrent'>,
  plan: RecoveryPlan,
  version: string,
  valueIn: (fields: Readonly<Record<string, Value>>, field: string) => Value,
): Promise<'matches' | 'differs' | 'failed'> {
  try {
    const stored = await host.readCurrent(plan);
    const matches = stored?.version === version && plan.steps.every((step) => sameValue(valueIn(stored.fields, step.field), step.to));
    return matches ? 'matches' : 'differs';
  } catch {
    return 'failed';
  }
}
