# @logbird/hono

## Requirements

- **hono 4.12.3 or later in 4.x** (peer `^4.12.3`), Node 20 or later. The floor is the lowest hono with which this
  package's published types check under `strict` and `skipLibCheck: false` (tested at the floor and at the latest 4.x):
  - below 4.5.0, this package's `MiddlewareHandler<{ Variables: AuditVariables }>` fails hono's `Env` constraint;
  - from 4.5.0 to 4.12.2, hono's own declarations need DOM types (`RequestInfo`) that a Node project without the DOM
    library lacks;
  - 4.12.3 and later pass.
- Install `@logbird/sdk` too: your code imports the `Logbird` client from it.
- ES modules only; the declarations are checked with TypeScript 6 and 7.

## Install

```sh
npm install --save-exact @logbird/sdk@0.6.0 @logbird/hono@0.6.0
# or
pnpm add --save-exact @logbird/sdk@0.6.0 @logbird/hono@0.6.0
```

To use GitHub release assets or test unreleased changes, [install matching tarballs](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs)
and override `@logbird/sdk` so the adapter uses the same file as your application.

## Usage

```ts
import { Hono } from 'hono';
import { Logbird, type LogbirdError } from '@logbird/sdk';
import { logbird, type AuditVariables } from '@logbird/hono';
const reportAudit = ({ code, status, count }: LogbirdError) => console.error('Logbird audit', { code, status, count });
const client = new Logbird({
  endpoint: process.env.LOGBIRD_ENDPOINT!,
  apiKey: process.env.LOGBIRD_INGEST_KEY!,
  onError: reportAudit,
});
const capture = logbird({ client, actor: c => ({ type: 'user', id: 'resolved-session-user' }), tenant: c => ({ id: 'resolved-session-tenant' }), autoTrack: {}, onError: reportAudit });
const app = new Hono<{ Variables: AuditVariables }>();
app.use(capture);
app.post('/records', c => { c.var.audit('record.created', { targets: [{ type: 'record', id: '123' }] }); return c.json({ ok: true }); });
// In the host's shutdown handler, await capture.shutdown().
```

Options: `client`, optional `actor(c)`, `impersonator(c)` and `tenant(c)` resolvers (sync/async), optional `executor(c)`, `ip(c)`, `requestId(c)`, `operationId(c)`,
`useOperationHeader`, `useRequestIdHeader`, `geo` (`'cloudflare'`, `'vercel'` or a resolver; off by default, see the SDK's `CaptureOptions.geo`), `onError(error)`,
`autoTrack: { methods?: string[], skip?: (c) => boolean, asParent?: boolean, includeErrorMessage?: boolean }`. Defaults track POST/PUT/PATCH/DELETE; methods match exactly (upper case).
Without `autoTrack` the middleware never reads `c.res`. The request event is `http.<method>` with `metadata` `{ path, status?, durationMs, events, error? }`: `events` counts the request's own `audit()` calls,
`error` is `{ name, code?, status? }` when the handler threw (name and code only when they look like identifiers; never the stack; the message, cut to 256 characters, only with `includeErrorMessage`).
A value thrown past Hono's error handler (a non-Error throw) is recorded without `status` and re-thrown unchanged; a handler that returns no response (Hono answers 500) is recorded as a failure without `status`.
`asParent: true` makes the request event the `context.parentEventId` of the request's other events (those that set none), so the console's operation tree
shows the request with its actions under it; `skip` then runs before the handler, and under queue pressure an action can be delivered while its request event is dropped. `c.var.audit.set({ metadata, context, actor, tenant })` adds to every
later event of the request, the request event included; see [request context](../../sdk/README.md#request-context-diffs-and-typed-actions).
The SDK reads the inbound `x-logbird-operation` and `x-request-id` headers only with `useOperationHeader` and `useRequestIdHeader` (off by default): any caller can send these headers, so enable them only behind a trusted ingress that sets them itself or strips or overwrites what a client sent.
The flags set only the fallback: an id set on the event, then a `requestId(c)` / `operationId(c)` resolver that returns a value, take precedence; otherwise the header, when its flag is on and its value is at most 256 characters, and a generated UUID last.
Use authenticated context for resolvers. Headers only supply correlation, never authorization.
Workers executionCtx.waitUntil flushes queued events after responses; Node/Bun own their shutdown lifecycle.
See [design](../../../docs/integrations.md) and [example](../../../examples/hono).

## Per-route authentication

```ts
const app = new Hono<{ Variables: AuditVariables & {
  user: { id: string } | undefined; requestId: string;
} }>();
// Host logging middleware sets requestId before capture.
app.use(hostLoggingMiddleware);
const capture = logbird({
  client,
  actor: c => c.get('user') ? { type: 'user', id: c.get('user').id } : undefined,
  requestId: c => c.get('requestId'),
  autoTrack: {},
});
app.use(capture);
app.post('/records', async (c, next) => {
  const user = await authenticate(c.req.raw);
  if (!user) return c.text('Unauthorized', 401);
  c.set('user', user);
  await next();
}, c => {
  const eventId = c.var.audit('record.created');
  return c.json({ eventId });
});
```

Resolvers run for each audit call; automatic tracking after the route also sees the guard's
identity. Explicit event actor/tenant/executor/context.ip skip the corresponding resolver.
Failures omit only the failing field and report `capture_resolver_failed` through `onError`.
Log the error's `code` and any numeric `status` or `count`. `audit()` returns the event ID
immediately. Use `await c.var.audit.carrier({ parentEventId: eventId })` to propagate it into worker data.
Edge `waitUntil` drains pending context resolution before flushing. Both
`audit.pending()` and the edge wait include `audit.carrier()` resolvers. Carrier
resolution is host work outside the SDK's `maxQueueSize` limit. Node hosts
await `capture.shutdown()`, which includes pending capture resolution in the
same budget as queued and in-flight delivery. Handle a rejected shutdown promise as a
delivery failure. Blank event ids get a UUID. The id returned by `audit()`
is preserved in the event sent even when `beforeSend` returns a different id.
See the [SDK options and worker guide](../../sdk/README.md).
