import { encodeRecordPair, readQueryValue } from '@logbird/contracts/record-selector';
import type { AuditEvent } from '@logbird/sdk/read';
import { type ReadScope, type ViewerClient, ViewerError } from './client';

export interface MemoryClientOptions {
  /** What the reader may see. It limits every read, as Logbird limits a viewer token. Masks are not applied to the events. */
  scope: ReadScope;
  /** The retention period the history states. 90 by default. */
  retentionDays?: number;
}

/** One term the history kit writes: `field:"value"`, or `action:(a OR b*)`. */
const TERM = /(\w+):(?:("(?:[^"\\]|\\[\s\S])*")|\(([^()]*)\))(?: AND |$)/y;

/** Whether an event matches a query of the history kit. Any other query is refused, as Logbird refuses one it cannot read. */
function matches(event: AuditEvent, q: string): boolean {
  TERM.lastIndex = 0;
  while (TERM.lastIndex < q.length) {
    const term = TERM.exec(q);
    if (!term) throw new ViewerError('query_invalid');
    const [, field, quoted, group] = term;
    if (field === 'action' && group !== undefined) {
      const actions = group.split(' OR ');
      if (!actions.some((action) => (action.endsWith('*') ? event.action.startsWith(action.slice(0, -1)) : event.action === action))) return false;
      continue;
    }
    if (quoted === undefined) throw new ViewerError('query_invalid');
    const { value } = readQueryValue(quoted);
    if (field === 'record') {
      if (!event.targets.some((target) => encodeRecordPair(target.type, target.id) === value)) return false;
    } else if (field === 'actor') {
      if (event.actor?.id !== value) return false;
    } else if (field === 'operation') {
      if (event.context.operationId !== value) return false;
    } else if (field === 'outcome') {
      if (event.outcome !== value) return false;
    } else throw new ViewerError('query_invalid');
  }
  return true;
}

const instant = (bound: string | number) => new Date(bound).toISOString();
/** Events at one time are ordered by id, as Logbird orders them. */
const position = (event: AuditEvent) => `${event.timestamp} ${event.id}`;

/**
 * A client that reads the events you give it, for demos, stories and tests: no server, token or network. It answers the
 * queries the history kit writes, and refuses a query of your own (`q`).
 */
export function createMemoryClient(events: readonly AuditEvent[], { scope, retentionDays = 90 }: MemoryClientOptions): ViewerClient {
  const { tenantId, target, actionPrefixes } = scope;
  const visible = events
    .filter(
      (event) =>
        event.tenant?.id === tenantId &&
        (!target || event.targets.some((given) => given.type === target.type && given.id === target.id)) &&
        (!actionPrefixes || actionPrefixes.some((prefix) => event.action.startsWith(prefix))),
    )
    .sort((a, b) => (position(a) < position(b) ? -1 : 1));
  const byId = new Map(visible.map((event) => [event.id, event]));

  return {
    async search({ q, from, to, limit = 50, order = 'desc', cursor }) {
      // Without a start Logbird reads the 24 hours before now.
      const range = { from: instant(from ?? Date.now() - 86_400_000), to: instant(to ?? Date.now()) };
      const found = visible.filter((event) => event.timestamp >= range.from && event.timestamp < range.to && (!q || matches(event, q)));
      if (order === 'desc') found.reverse();
      const start = cursor === undefined ? 0 : found.findIndex((event) => position(event) === cursor) + 1;
      const data = found.slice(start, start + limit);
      const last = data.at(-1);
      return {
        data,
        nextCursor: last && start + limit < found.length ? position(last) : null,
        total: found.length,
        totalExact: true,
        range,
        tookMs: 0,
      };
    },
    async event(id) {
      const event = byId.get(id);
      if (!event) return null;
      // Causes, the furthest first. A cause outside the scope ends the chain, and a loop of causes ends too.
      const parents: AuditEvent[] = [];
      for (let cause = byId.get(event.context.parentEventId); cause && cause !== event && !parents.includes(cause);) {
        parents.unshift(cause);
        cause = byId.get(cause.context.parentEventId);
      }
      const { operationId } = event.context;
      return {
        event,
        parents,
        childCount: visible.filter((other) => other.context.parentEventId === id).length,
        operationSize: operationId ? visible.filter((other) => other.context.operationId === operationId).length : 0,
      };
    },
    horizon: async () => ({ retentionDays, oldestEventAt: visible[0]?.timestamp ?? null }),
    scope: () => scope,
  };
}
