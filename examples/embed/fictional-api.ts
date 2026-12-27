import { randomBytes } from 'node:crypto';
import { type ReadScope, searchQuerySchema, viewerTokenRequestSchema } from '@logbird/contracts';
import { readQueryValue } from '@logbird/contracts/record-selector';
import type { AuditEvent } from '@logbird/sdk/read';
import { type Context, Hono } from 'hono';

const FICTIONAL_READ_KEY = 'lb_read_fictional';
const FIRST = '1900-01-01T00:00:00.000Z';

/** The few terms the history kit writes. Anything else is refused, as Logbird refuses a query it cannot read. */
function matches(event: AuditEvent, q: string): boolean {
  return q.split(' AND ').every((term) => {
    const [, field, raw = ''] = /^\(?(\w+):([\s\S]+?)\)?$/.exec(term) ?? [];
    const { value } = readQueryValue(raw);
    if (field === 'record') return event.targets.some((target) => `${target.type}:${target.id}` === value);
    if (field === 'actor') return event.actor?.id === value;
    if (field === 'operation') return event.context.operationId === value;
    if (field === 'outcome') return event.outcome === value;
    if (field === 'action')
      return raw
        .replace(/^\(/, '')
        .split(' OR ')
        .some((action) => (action.endsWith('*') ? event.action.startsWith(action.slice(0, -1)) : event.action === action));
    throw new SyntaxError(`Unknown term ${term}`);
  });
}

function masked(event: AuditEvent, scope: ReadScope): AuditEvent {
  const hide = new Set(scope.mask);
  const { ip, userAgent, client, ...context } = event.context;
  return {
    ...event,
    actor: event.actor?.email && hide.has('actor_email') ? { ...event.actor, email: `masked:${'0c829048f7359dac78870f66'}` } : event.actor,
    context: {
      ...context,
      ip: hide.has('ip') ? '' : ip,
      userAgent: hide.has('user_agent') ? '' : userAgent,
      ...(client && !hide.has('user_agent') ? { client } : {}),
    },
  };
}

/**
 * An in-memory stand-in for the four Logbird routes the history kit uses, so the example runs without a server. It
 * follows docs/scoped-read-access.md: scope and masks on every read, paging by time and id, and 401 after expiry.
 */
export function fictionalApi(events: AuditEvent[], origin: string) {
  const tokens = new Map<string, { scope: ReadScope; expiresAt: number }>();
  const app = new Hono();
  const refuse = (c: Context, status: 401 | 403 | 404 | 422, code: string) => c.json({ error: { code, message: code } }, status);

  app.post('/v1/viewer-tokens', async (c) => {
    if (c.req.header('authorization') !== `Bearer ${FICTIONAL_READ_KEY}`) return refuse(c, 401, 'invalid_api_key');
    const input = viewerTokenRequestSchema.safeParse(await c.req.json());
    if (!input.success) return refuse(c, 422, 'validation_error');
    const token = `lbv1.${randomBytes(24).toString('base64url')}.${randomBytes(24).toString('base64url')}`;
    const expiresAt = Date.now() + input.data.ttlSeconds * 1000;
    tokens.set(token, { scope: input.data.scope, expiresAt });
    return c.json({ token, expiresAt: new Date(expiresAt).toISOString(), scope: input.data.scope }, 201);
  });

  app.use('/v1/*', async (c, next) => {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Vary', 'Origin');
    if (c.req.method === 'OPTIONS') {
      c.header('Access-Control-Allow-Headers', 'authorization');
      return c.body(null, 204);
    }
    await next();
  });
  const visible = (c: Context) => {
    const token = tokens.get(c.req.header('authorization')?.replace('Bearer ', '') ?? '');
    if (!token || token.expiresAt <= Date.now()) return undefined;
    const { tenantId, target, actionPrefixes } = token.scope;
    return events
      .filter(
        (event) =>
          event.tenant?.id === tenantId &&
          (!target || event.targets.some((given) => given.type === target.type && given.id === target.id)) &&
          (!actionPrefixes || actionPrefixes.some((prefix) => event.action.startsWith(prefix))),
      )
      .map((event) => masked(event, token.scope));
  };

  app.get('/v1/project', (c) => {
    const rows = visible(c);
    if (!rows) return refuse(c, 401, 'invalid_api_key');
    return c.json({ retentionDays: 90, oldestEventAt: rows.map((event) => event.timestamp).sort()[0] ?? null });
  });
  app.get('/v1/events', (c) => {
    const rows = visible(c);
    if (!rows) return refuse(c, 401, 'invalid_api_key');
    const { q, from, to = new Date().toISOString(), limit, order, cursor } = searchQuerySchema.parse(c.req.query());
    const range = { from: from ?? FIRST, to };
    const direction = order === 'asc' ? 1 : -1;
    const position = (event: AuditEvent) => `${event.timestamp} ${event.id}`;
    let found: AuditEvent[];
    try {
      found = rows.filter((event) => event.timestamp >= range.from && event.timestamp < range.to && (!q || matches(event, q)));
    } catch {
      return refuse(c, 422, 'invalid_query');
    }
    found.sort((a, b) => (position(a) < position(b) ? -direction : direction));
    const after = cursor ? Buffer.from(cursor, 'base64url').toString() : undefined;
    const start = after ? found.findIndex((event) => position(event) === after) + 1 : 0;
    const data = found.slice(start, start + limit);
    const last = data.at(-1);
    const nextCursor = last && start + limit < found.length ? Buffer.from(position(last)).toString('base64url') : null;
    return c.json({ data, nextCursor, total: found.length, totalExact: true, range, tookMs: 0 });
  });
  app.get('/v1/events/:id', (c) => {
    const rows = visible(c);
    if (!rows) return refuse(c, 401, 'invalid_api_key');
    const event = rows.find((row) => row.id === c.req.param('id'));
    if (!event) return refuse(c, 404, 'not_found');
    const parent = rows.find((row) => row.id === event.context.parentEventId);
    return c.json({
      event,
      payload: null,
      parents: parent ? [parent] : [],
      childCount: rows.filter((row) => row.context.parentEventId === event.id).length,
      operationSize: event.context.operationId ? rows.filter((row) => row.context.operationId === event.context.operationId).length : 0,
    });
  });
  return app;
}
fictionalApi.readKey = FICTIONAL_READ_KEY;
