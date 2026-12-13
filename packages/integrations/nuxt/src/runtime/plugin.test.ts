import { changesBetween, defineActions } from '@logbird/sdk';
import { typedAudit } from '@logbird/sdk/integration';
import { createApp, eventHandler, toWebHandler } from 'h3';
import type { NitroRuntimeHooks } from 'nitropack';
import { expect, it, vi } from 'vitest';
import type { LogbirdHooks } from './hooks';

const registered: Partial<NitroRuntimeHooks> = {};
function hook<K extends keyof NitroRuntimeHooks>(name: K, callback: NitroRuntimeHooks[K]) {
  registered[name] = callback;
}
vi.mock('nitropack/runtime', () => ({
  defineNitroPlugin: (setup: (app: { hooks: { hook: typeof hook } }) => void) => setup({ hooks: { hook } }),
  useRuntimeConfig: () => ({ logbird: { endpoint: 'http://unused', ingestKey: 'fake' } }),
}));
const onWarning = vi.fn<NonNullable<LogbirdHooks['onWarning']>>();
const onError = vi.fn();
vi.mock('#logbird-hooks', () => ({
  default: { authorize: () => false, geo: 'cloudflare', onWarning, onError } satisfies LogbirdHooks,
}));

it('routes geo, catalogue and change warnings through the server hook while still delivering the event', async () => {
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const { events } = JSON.parse(String(init.body));
    return Response.json({ accepted: 1, ids: [events[0].id], rejected: [] }, { status: 202 });
  });
  vi.stubGlobal('fetch', fetch);
  try {
    await import('./plugin');
    const app = createApp({ onRequest: registered.request });
    const actions = defineActions({ updated: { targets: ['record', 'invoice'] } });
    app.use(
      eventHandler(async (event) => {
        const audit = typedAudit(event.context.audit, actions, { validate: true });
        audit('updated', { targets: [{ type: 'record', id: 'one' }], changes: changesBetween({}, { a: 1, b: 2 }, { limit: 1 }) });
        await event.context.audit.pending();
        return { ok: true };
      }),
    );
    const response = await toWebHandler(app)(new Request('http://local/', { headers: { 'cf-ipcountry': 'invalid' } }));
    expect(response.status).toBe(200);
  } finally {
    await registered.close?.();
    vi.unstubAllGlobals();
  }
  expect(onWarning.mock.calls.map(([warning]) => warning.code)).toEqual(['geo_invalid', 'action_targets_missing', 'changes_truncated']);
  expect(onError).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
});
