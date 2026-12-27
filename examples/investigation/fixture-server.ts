import { normalizeEvent, toEvent } from '@logbird/clickhouse';
import type { AuditEvent } from '@logbird/contracts';
import { parseQueryExpression, type QueryExpression } from '@logbird/contracts/query-syntax';
import { decodeRecordPair, readQueryValue } from '@logbird/contracts/record-selector';
import type { EventInput } from '@logbird/sdk';
import type { ReadOptions } from '@logbird/sdk/read';

/**
 * Stands in for a Logbird project so the example runs without services. Events go through the server's own normalizer
 * and query parser, and the SDK reads them over the three routes it uses. It checks no key and implements only the
 * search terms this example sends; anything else fails the request.
 */
export function fixtureServer(pageSize = 5) {
  const stored = new Map<string, AuditEvent>();
  const receive = async (events: readonly EventInput[], receivedAt: Date) => {
    for (const event of events) {
      const normalized = normalizeEvent(event, { projectId: 'prj_fixture', receivedAt });
      if (!normalized.ok) throw new Error(normalized.reason);
      const { event_id: id } = normalized.row;
      if (!stored.has(id)) stored.set(id, toEvent(normalized.row));
    }
  };
  const ordered = () => [...stored.values()].sort((a, b) => (a.timestamp + a.id < b.timestamp + b.id ? -1 : 1));

  function search(url: URL) {
    const get = (name: string) => url.searchParams.get(name) ?? '';
    const [from, to] = [get('from'), get('to')];
    if (get('order') !== 'asc' || !from || !to) throw new Error('The fixture only answers ascending reads with a window');
    const matches = filter(get('q'));
    const found = ordered().filter((event) => event.timestamp >= from && event.timestamp < to && matches(event));
    const start = Number(get('cursor') || 0);
    const next = start + pageSize < found.length ? String(start + pageSize) : null;
    return { data: found.slice(start, start + pageSize), nextCursor: next, total: found.length, totalExact: true, range: { from, to }, tookMs: 0 };
  }
  function detail(id: string) {
    const event = stored.get(id);
    if (!event) return null;
    const parents: AuditEvent[] = [];
    for (let parent = stored.get(event.context.parentEventId); parent; parent = stored.get(parent.context.parentEventId)) parents.unshift(parent);
    const count = (test: (other: AuditEvent) => boolean) => [...stored.values()].filter(test).length;
    const { operationId } = event.context;
    return {
      event,
      parents,
      payload: null,
      childCount: count((other) => other.context.parentEventId === id),
      operationSize: operationId ? count((other) => other.context.operationId === operationId) : 0,
    };
  }
  const fetch = async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body =
      url.pathname === '/v1/project'
        ? { retentionDays: 90, oldestEventAt: ordered()[0]?.timestamp ?? null }
        : url.pathname === '/v1/events'
          ? search(url)
          : detail(decodeURIComponent(url.pathname.slice('/v1/events/'.length)));
    return new Response(JSON.stringify(body), { status: body ? 200 : 404, headers: { 'Content-Type': 'application/json' } });
  };
  const reader: ReadOptions = { endpoint: 'http://logbird.invalid', readKey: 'lb_read_fixture', fetch };
  return { reader, receive };
}

const FIELDS: Record<string, (event: AuditEvent, value: string) => boolean> = {
  env: (event, value) => event.environment === value,
  tenant: (event, value) => event.tenant?.id === value,
  operation: (event, value) => event.context.operationId === value,
  parent: (event, value) => event.context.parentEventId === value,
  record: (event, value) => {
    const record = decodeRecordPair(value);
    return event.targets.some((target) => target.type === record?.type && target.id === record.id);
  },
};
function filter(q: string): (event: AuditEvent) => boolean {
  const text = (token: { start: number; end: number }) => readQueryValue(q.slice(token.start, token.end)).value;
  const compile = (expression: QueryExpression): ((event: AuditEvent) => boolean) => {
    const any = expression.map((terms) =>
      terms.map(({ atom }) => {
        if (atom.kind === 'group') return compile(atom.expression);
        const matches = atom.kind === 'field' ? FIELDS[atom.field] : undefined;
        if (atom.kind !== 'field' || !matches || (atom.value.kind !== 'value' && atom.value.kind !== 'group'))
          throw new Error(`The fixture does not implement this search: ${q}`);
        const values = (atom.value.kind === 'group' ? atom.value.members : [atom.value.token]).map(text);
        return (event: AuditEvent) => values.some((value) => matches(event, value));
      }),
    );
    return (event) => any.some((terms) => terms.every((term) => term(event)));
  };
  return compile(parseQueryExpression(q));
}
