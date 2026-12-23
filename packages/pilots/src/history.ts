import type { AuditEvent } from '@logbird/sdk/read';
import type { PilotCounts, PilotEvent, PilotOutcome, PilotScenario, PilotScope, PilotViewer } from './types';

/**
 * What a host product may show: an allowlist that leaves out email, IP address, user agent, unlisted attributes and the
 * original payload. Demo events and stored events both become this shape, so one page can render either.
 */
export interface HistoryEvent {
  id: string;
  occurredAt: string;
  action: string;
  outcome: string;
  description: string;
  actor: { type: string; id: string; name: string } | null;
  impersonator: { id: string; name: string } | null;
  /** `attempt` is null when the executor reported none. */
  executor: { type: string; id: string; attempt: number | null } | null;
  tenantId: string | null;
  targets: { type: string; id: string; name: string }[];
  /** A null side was not recorded. That differs from an empty value. */
  changes: { field: string; before: string | null; after: string | null }[];
  operationId: string;
  parentEventId: string | null;
  evidence: Record<string, string>;
}

const EVIDENCE = 'metadata.evidence.';

export function historyFromPilot(event: PilotEvent): HistoryEvent {
  return {
    id: event.id,
    occurredAt: event.occurredAt,
    action: event.action,
    outcome: event.outcome,
    description: event.description,
    actor: { type: event.actor.type, id: event.actor.id, name: event.actor.name ?? '' },
    impersonator: event.impersonator ? { id: event.impersonator.id, name: event.impersonator.name ?? '' } : null,
    executor: { type: event.executor.type, id: event.executor.id, attempt: event.executor.attempt ?? null },
    tenantId: event.tenant?.id ?? null,
    targets: event.targets.map(({ type, id, name }) => ({ type, id, name: name ?? '' })),
    changes: (event.changes ?? []).map(({ field, before, after }) => ({
      field,
      before: before === undefined ? null : String(before),
      after: after === undefined ? null : String(after),
    })),
    operationId: event.context.operationId,
    parentEventId: event.context.parentEventId ?? null,
    evidence: Object.fromEntries(Object.entries(event.metadata.evidence).map(([key, value]) => [key, String(value)])),
  };
}

export function historyFromStored(event: AuditEvent): HistoryEvent {
  return {
    id: event.id,
    occurredAt: event.timestamp,
    action: event.action,
    outcome: event.outcome,
    description: event.description,
    actor: event.actor && { type: event.actor.type, id: event.actor.id, name: event.actor.name },
    impersonator: event.impersonator && { id: event.impersonator.id, name: event.impersonator.name },
    executor: event.executor && { type: event.executor.type, id: event.executor.id, attempt: event.executor.attempt || null },
    tenantId: event.tenant?.id ?? null,
    targets: event.targets.map(({ type, id, name }) => ({ type, id, name })),
    changes: event.changes.map(({ field, before, after, beforeKind, afterKind }) => ({
      field,
      before: beforeKind === 'absent' ? null : before,
      after: afterKind === 'absent' ? null : after,
    })),
    operationId: event.context.operationId,
    parentEventId: event.context.parentEventId || null,
    evidence: Object.fromEntries(
      Object.entries(event.attributes)
        .filter(([key]) => key.startsWith(EVIDENCE))
        .map(([key, value]) => [key.slice(EVIDENCE.length), value]),
    ),
  };
}

const names = (event: HistoryEvent, type: string, id: string) => event.targets.some((target) => target.type === type && target.id === id);

/** The rule Logbird applies to a scoped read: the tenant, then one matching target, then an action prefix. */
export function inScope(scope: PilotScope, event: HistoryEvent): boolean {
  const { tenantId, target, actionPrefixes } = scope;
  return (
    event.tenantId === tenantId &&
    (!target || names(event, target.type, target.id)) &&
    (!actionPrefixes || actionPrefixes.some((prefix) => event.action.startsWith(prefix)))
  );
}
export const viewerHistory = (viewer: PilotViewer, events: readonly HistoryEvent[]) => events.filter((event) => inScope(viewer.scope, event));

export interface HistoryFilter {
  action?: string;
  outcome?: PilotOutcome;
  /** `type:id`. */
  target?: string;
  parentEventId?: string;
}

/** Events in time order, with the lookups that answers and causal views need. */
export class HistoryIndex {
  readonly events: readonly HistoryEvent[];
  private readonly byId: Map<string, HistoryEvent>;
  constructor(events: readonly HistoryEvent[]) {
    this.byId = new Map(events.map((event) => [event.id, event]));
    this.events = [...this.byId.values()].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
  }
  get(id: string) {
    return this.byId.get(id);
  }
  all({ action, outcome, target, parentEventId }: HistoryFilter): HistoryEvent[] {
    const split = target?.indexOf(':') ?? -1;
    return this.events.filter(
      (event) =>
        (action === undefined || event.action === action) &&
        (outcome === undefined || event.outcome === outcome) &&
        (parentEventId === undefined || event.parentEventId === parentEventId) &&
        (target === undefined || names(event, target.slice(0, split), target.slice(split + 1))),
    );
  }
  first(filter: HistoryFilter) {
    return this.all(filter)[0];
  }
  /** Recorded causes, furthest first. It stops where a parent is outside this view. */
  ancestors(id: string): HistoryEvent[] {
    const chain: HistoryEvent[] = [];
    const seen = new Set([id]);
    let parent = this.get(this.get(id)?.parentEventId ?? '');
    while (parent && !seen.has(parent.id)) {
      seen.add(parent.id);
      chain.unshift(parent);
      parent = this.get(parent.parentEventId ?? '');
    }
    return chain;
  }
  /** Tries of the same work: one action by one executor for one cause, in time order. */
  attempts(event: HistoryEvent): HistoryEvent[] {
    if (!event.executor?.attempt || !event.parentEventId) return [event];
    return this.all({ action: event.action, parentEventId: event.parentEventId }).filter((other) => other.executor?.id === event.executor?.id);
  }
}

export interface CausalNode {
  event: HistoryEvent;
  /** True when the recorded parent belongs to another operation. The operations stay separate. */
  crossesOperation: boolean;
  /** The recorded parent when this view does not hold it. */
  hiddenParentId: string | null;
  children: CausalNode[];
}

/** The recorded cause tree. Only `parentEventId` makes a link; closeness in time never does. */
export function causalTree(events: readonly HistoryEvent[]): CausalNode[] {
  const history = new HistoryIndex(events);
  const nodes = new Map<string, CausalNode>();
  for (const event of history.events) nodes.set(event.id, { event, crossesOperation: false, hiddenParentId: null, children: [] });
  const roots: CausalNode[] = [];
  for (const node of nodes.values()) {
    const { id, parentEventId, operationId } = node.event;
    const parent = parentEventId === null ? undefined : nodes.get(parentEventId);
    // An event inside its own ancestry would hang the tree off itself: keep it as a root.
    if (!parent || parent === node || history.ancestors(id).some((cause) => cause.parentEventId === id)) {
      node.hiddenParentId = parent ? null : parentEventId;
      roots.push(node);
      continue;
    }
    node.crossesOperation = parent.event.operationId !== operationId;
    parent.children.push(node);
  }
  return roots;
}

/** Counts in the shape of `scenario.expected`, so actual and expected compare directly. */
export function countPilot(scenario: PilotScenario, events: readonly HistoryEvent[]): PilotCounts {
  const history = new HistoryIndex(events);
  const tenants: PilotCounts['tenants'] = {};
  const outcomes: PilotCounts['outcomes'] = {};
  for (const { tenantId, outcome } of history.events) {
    if (tenantId !== null) tenants[tenantId] = (tenants[tenantId] ?? 0) + 1;
    if (outcome !== 'success') outcomes[outcome as PilotOutcome] = (outcomes[outcome as PilotOutcome] ?? 0) + 1;
  }
  return {
    total: history.events.length,
    tenants,
    withoutTenant: history.events.filter((event) => event.tenantId === null).length,
    outcomes,
    impersonated: history.events.filter((event) => event.impersonator).length,
    records: scenario.expected.records.map(({ record, tenantId }) => {
      const matching = history.all({ target: record });
      return { record, tenantId, inTenant: matching.filter((event) => event.tenantId === tenantId).length, inProject: matching.length };
    }),
  };
}
