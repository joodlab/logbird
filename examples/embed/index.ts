import { serve } from '@hono/node-server';
import { createViewerToken, type ReadScope } from '@logbird/embed/server';
import { Logbird } from '@logbird/sdk';
import { build } from 'esbuild';
import { Hono } from 'hono';
import { fictionalEvents } from './events';
import { fictionalApi } from './fictional-api';

const port = Number(process.env.PORT ?? 4740);
const origin = `http://localhost:${port}`;
const real = process.env.LOGBIRD_ENDPOINT;
const endpoint = real ?? `http://localhost:${port + 1}`;
const readKey = real ? process.env.LOGBIRD_READ_KEY : fictionalApi.readKey;
if (!readKey) throw new Error('Set LOGBIRD_READ_KEY to a read key whose embed origins include this page.');
const events = fictionalEvents(Date.now());

if (!real) serve({ fetch: fictionalApi(events, origin).fetch, port: port + 1, hostname: '127.0.0.1' });
else if (process.env.LOGBIRD_INGEST_KEY) {
  // Sends the fictional events to your own disposable project.
  const logbird = new Logbird({ endpoint, apiKey: process.env.LOGBIRD_INGEST_KEY, onError: console.error });
  const run = Date.now().toString(36);
  const named = (id: string) => (id ? `${run}_${id}` : undefined);
  for (const { id, timestamp, actor, impersonator, executor, tenant, targets, changes, context, action, outcome, description } of events)
    logbird.track({
      id: named(id),
      action,
      outcome,
      description,
      occurredAt: timestamp,
      actor: actor ?? undefined,
      impersonator: impersonator ?? undefined,
      executor: { type: executor?.type, id: executor?.id, name: executor?.name },
      tenant: tenant ?? undefined,
      targets,
      changes: changes.map(({ field, before, after, beforeKind, afterKind }) => ({
        field,
        ...(beforeKind === 'absent' ? {} : { before: sent(before, beforeKind) }),
        ...(afterKind === 'absent' ? {} : { after: sent(after, afterKind) }),
      })),
      context: {
        operationId: context.operationId || undefined,
        parentEventId: named(context.parentEventId),
        ip: context.ip || undefined,
        userAgent: context.userAgent || undefined,
      },
    });
  await logbird.shutdown();
}
function sent(text: string, kind: string | undefined) {
  return kind === 'number' || kind === 'null' ? (JSON.parse(text) as unknown) : text;
}

const { outputFiles } = await build({
  entryPoints: ['element', 'react', 'vue'].map((name) => new URL(`client/${name}.ts`, import.meta.url).pathname.replace(/^\/(?=[A-Z]:)/, '')),
  bundle: true,
  format: 'esm',
  write: false,
  outdir: 'out',
  define: {
    'process.env.NODE_ENV': '"development"',
    __VUE_OPTIONS_API__: 'true',
    __VUE_PROD_DEVTOOLS__: 'false',
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
  },
});
const scripts = new Map(outputFiles.map((file) => [file.path.replace(/^.*[\\/]/, ''), file.text]));

const app = new Hono();
// Your application checks the session here. The scope comes from that session, never from the browser.
const scope: ReadScope = { tenantId: 'biz_atlas', mask: process.env.EMBED_MASK === 'on' ? ['ip', 'user_agent', 'actor_email'] : undefined };
app.post('/history-token', async (c) => {
  // Another site cannot read this answer, and this stops it from even asking.
  if (c.req.header('origin') !== origin) return c.json({ error: 'forbidden' }, 403);
  c.header('Cache-Control', 'no-store');
  return c.json(await createViewerToken({ endpoint, readKey, scope }));
});
app.get('/:script{[a-z]+\\.js}', (c) => {
  const text = scripts.get(c.req.param('script'));
  return text ? c.body(text, 200, { 'Content-Type': 'text/javascript' }) : c.notFound();
});
app.get('/:page{(react|vue)?}', (c) => {
  const page = c.req.param('page') || 'element';
  const arabic = c.req.query('locale') === 'ar';
  const language = arabic ? 'ar' : 'en';
  // The history itself needs no inline style or script, so a strict policy works.
  c.header('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' ${new URL(endpoint).origin}`);
  return c.html(`<!doctype html>
<html lang="${language}" dir="${arabic ? 'rtl' : 'ltr'}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>History example</title><link rel="stylesheet" href="/page.css"></head>
<body><main id="app" data-endpoint="${endpoint}"></main><script type="module" src="/${page}.js"></script></body>
</html>`);
});
app.get('/page.css', (c) =>
  c.body(
    `:root { color-scheme: light dark; background: Canvas; color: CanvasText; } body { font-family: system-ui, sans-serif; margin: 1rem; } main { max-width: 48rem; margin-inline: auto; }`,
    200,
    { 'Content-Type': 'text/css' },
  ),
);
serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () =>
  console.log(`History example: ${origin}, ${origin}/react and ${origin}/vue. Add ?locale=ar for Arabic.`),
);
