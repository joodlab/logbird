import { PILOTS, type PilotScenario, type PilotViewer } from '@logbird/pilots';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHistoryHandler } from './history.server';

const scenario = PILOTS[0] as PilotScenario;
const logbird = vi.fn<typeof fetch>();
const viewers = new Map<string, PilotViewer>(scenario.viewers.map((viewer) => [viewer.userId, viewer]));
const history = createHistoryHandler({
  endpoint: 'http://logbird.invalid',
  readKey: 'read-key-kept-on-the-server',
  scenario,
  from: '2026-11-16T00:00:00.000Z',
  session: (request) => request.headers.get('x-demo-user'),
  access: (userId) => viewers.get(userId) ?? null,
});
const get = async (path: string, user?: string) => {
  const response = await history(new Request(`http://host.invalid${path}`, { headers: user ? { 'x-demo-user': user } : {} }));
  return { status: response.status, text: await response.text() };
};

beforeEach(() => {
  logbird.mockReset();
  vi.stubGlobal('fetch', logbird);
});
afterEach(() => vi.unstubAllGlobals());

it('refuses before contacting Logbird', async () => {
  expect(await get('/history')).toEqual({ status: 401, text: '{"error":"sign_in_required"}' });
  expect(await get('/history', 'gst_20')).toEqual({ status: 403, text: '{"error":"no_history_access"}' });
  expect(await get('/history/export', 'usr_lina')).toEqual({ status: 403, text: '{"error":"export_not_allowed"}' });
  expect(await get('/other', 'usr_omar')).toEqual({ status: 404, text: '{"error":"not_found"}' });
  expect(logbird).not.toHaveBeenCalled();
});

it('mints the masked scope of the signed-in user and nothing wider', async () => {
  logbird.mockRejectedValue(new Error('stop after the first call'));
  await get('/history?tenant=t_cedar', 'usr_lina');
  const [url, init] = logbird.mock.calls[0] ?? [];
  expect(url).toBe('http://logbird.invalid/v1/viewer-tokens');
  expect(JSON.parse(String(init?.body))).toEqual({
    scope: { tenantId: 't_harbor', target: { type: 'website', id: 'site_h1' }, mask: ['ip', 'user_agent', 'actor_email'] },
    ttlSeconds: 60,
  });
});

it('reports an outage as an error and leaks neither the key nor the token', async () => {
  logbird.mockResolvedValueOnce(Response.json({ token: 'lbv1.secret.token' }, { status: 201 }));
  logbird.mockRejectedValue(new Error('read-key-kept-on-the-server'));
  expect(await get('/history', 'usr_omar')).toEqual({ status: 503, text: '{"error":"history_unavailable"}' });
});

it('waits for the export before it to be released', async () => {
  const busy = { error: { code: 'export_busy', message: 'An export is already running.' } };
  logbird.mockResolvedValueOnce(Response.json({ token: 'lbv1.secret.token' }, { status: 201 }));
  logbird.mockResolvedValueOnce(Response.json(busy, { status: 429 }));
  logbird.mockResolvedValueOnce(new Response(''));
  expect(await get('/history/export', 'usr_omar')).toEqual({ status: 200, text: '' });
  expect(logbird).toHaveBeenCalledTimes(3);
});
