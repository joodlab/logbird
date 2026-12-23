import type { HistoryIndex } from './history';

export type PilotId = 'cms' | 'publishing' | 'accounting' | 'crm' | 'agent' | 'hospitality';
export type PilotOutcome = 'success' | 'failure' | 'denied' | 'partial' | 'unknown';
/** A record reference as `type:id`. */
type RecordRef = `${string}:${string}`;

/** One row of a pilot's event table. Its position in the list is its event number, starting at 1. */
export interface PilotStep {
  /** Letter of the operation this event belongs to. */
  operation: string;
  action: string;
  outcome?: PilotOutcome;
  /** A key of `people`. */
  actor: string;
  /** The support person acting as the actor, also a key of `people`. */
  impersonator?: string;
  /** `api`, or a worker with its attempt such as `publisher#2`. */
  executor: string;
  /** Left out for platform work that belongs to no tenant. */
  tenant?: string;
  targets: RecordRef[];
  /** Number of the event that caused this one. */
  parent?: number;
  description: string;
  /** Leave out `before` and `after` to record only that the field changed. */
  changes?: { field: string; before?: string | number | boolean; after?: string | number | boolean }[];
  /** Permitted facts, sent as `metadata.evidence`. Money is a decimal string beside its currency. */
  evidence?: Record<string, string | number | boolean>;
  /** Fields the host's own action carries and capture must drop. The runner fills each one with `PILOT_CANARY`. */
  withheld?: string[];
}

interface PilotPerson {
  type: 'user' | 'system' | 'contact' | 'guest';
  name?: string;
  email?: string;
}

/** A read scope in the shape Logbird's scoped keys and viewer tokens accept. */
export interface PilotScope {
  tenantId: string;
  target?: { type: string; id: string };
  actionPrefixes?: string[];
}

/** One person's access in the fictional host product. Viewing and exporting are separate permissions. */
export interface PilotViewer {
  id: string;
  userId: string;
  role: 'customer_admin' | 'record_viewer' | 'support_investigator';
  label: string;
  scope: PilotScope;
  canExport: boolean;
  /** Numbers of exactly the events this viewer may see. */
  sees: number[];
}

export interface PilotCounts {
  total: number;
  tenants: Record<string, number>;
  withoutTenant: number;
  /** Every outcome other than success. */
  outcomes: Partial<Record<PilotOutcome, number>>;
  impersonated: number;
  /** Events naming a record inside one tenant, and in the whole project. */
  records: { record: RecordRef; tenantId: string; inTenant: number; inProject: number }[];
}

/** A statement and the events that support it. */
export interface Claim {
  id: string;
  statement: string;
  /** `recorded` restates event fields. `inferred` joins events that no recorded parent links. */
  basis: 'recorded' | 'inferred';
  evidence: string[];
}
/** Something the events do not establish. */
export interface Uncertainty {
  id: string;
  statement: string;
  evidence: string[];
}
export interface GroundedAnswer {
  question: string;
  /** `answered` when every part of the question has a claim, `partial` when only some do. */
  status: 'answered' | 'partial' | 'not_answerable';
  claims: Claim[];
  uncertainties: Uncertainty[];
}
interface Finding {
  id: string;
  /** What is missing when `find` returns nothing, completing "No event in this view shows ...". */
  looksFor: string;
  find: (history: HistoryIndex) => Omit<Claim, 'id'> | undefined;
}

export interface PilotScenario {
  id: PilotId;
  title: string;
  question: string;
  /** The tenant the question is about. */
  focusTenant: string;
  tenants: Record<string, string>;
  people: Record<string, PilotPerson>;
  recordNames?: Record<RecordRef, string>;
  /** Builds the event table. `at(n)` is the time of event `n`; other numbers offset by whole minutes. */
  steps: (at: (event: number) => string) => PilotStep[];
  viewers: PilotViewer[];
  expected: PilotCounts;
  findings: Finding[];
  /** Limits that hold even when every finding is made. */
  caveats: (history: HistoryIndex) => Uncertainty[];
}

/** The capture envelope, a strict subset of the SDK's `EventInput`. A type alias, so it stays assignable to that open shape. */
export type PilotEvent = {
  id: string;
  occurredAt: string;
  environment: 'pilot';
  source: string;
  action: string;
  outcome: PilotOutcome;
  description: string;
  actor: { type: string; id: string; name?: string; email?: string };
  impersonator?: { id: string; name?: string };
  executor: { type: string; id: string; jobId?: string; attempt?: number };
  tenant?: { id: string; name: string };
  targets: { type: string; id: string; name?: string }[];
  changes?: { field: string; before?: string | number | boolean; after?: string | number | boolean }[];
  context: { operationId: string; parentEventId?: string; ip?: string; userAgent?: string };
  metadata: { evidence: Record<string, string | number | boolean> };
  schemaVersion: '1';
};
/** What the host product holds when the action happens: the event's fields plus content that must never be sent. */
export type PilotSourceAction = PilotEvent & { withheld: Record<string, string> };

export interface PilotRun {
  /** Lowercase letters, digits and dashes. It becomes part of every event and operation ID. */
  runId: string;
  /** Time of the first event. The others follow one minute apart. */
  baseTime: string;
}
