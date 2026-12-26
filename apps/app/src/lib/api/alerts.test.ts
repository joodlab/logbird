import { afterEach, expect, it, vi } from 'vitest';
import { alertRule } from '@/components/alerts/alert-fixtures';
import { alertErrorText, alertMutationRetry, alertsApi } from './alerts';
import { ApiRequestError } from './errors';

const answer = (status: number, body?: unknown, headers?: HeadersInit) => {
  const fetch = vi.fn(async () => new Response(body === undefined ? null : JSON.stringify(body), { status, headers }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
};
const requested = (fetch: ReturnType<typeof answer>) => fetch.mock.calls[0] as unknown as [string, RequestInit];
afterEach(() => vi.unstubAllGlobals());

it('encodes ids and leaves out unset query values', async () => {
  const fetch = answer(200, { data: [], nextCursor: null });
  await alertsApi.incidents('my project', 'rule/1', { status: 'open', cursor: undefined });
  const [url, init] = requested(fetch);
  expect(url).toMatch(/\/my%20project\/.*rule%2F1\/.*\?status=open$/);
  expect(init.method).toBe('GET');
});

it('accepts the empty answer of a deletion', async () => {
  const fetch = answer(204);
  await expect(alertsApi.remove('demo', 'rule_1')).resolves.toBeUndefined();
  expect(requested(fetch)[1].method).toBe('DELETE');
});

it('sends a change as JSON and returns the saved rule', async () => {
  const fetch = answer(200, alertRule({ muted: true }));
  await expect(alertsApi.update('demo', 'rule_1', { muted: true })).resolves.toMatchObject({ muted: true });
  expect(JSON.parse(String(requested(fetch)[1].body))).toEqual({ muted: true });
});

it('retries only a busy project, after the time the server names', async () => {
  answer(503, { error: { code: 'alert_mutation_busy', message: 'Busy' } }, { 'retry-after': '2' });
  const busy = await alertsApi.update('demo', 'rule_1', { muted: true }).catch((error: unknown) => error);
  expect(busy).toBeInstanceOf(ApiRequestError);
  expect(alertMutationRetry.retry(0, busy)).toBe(true);
  expect(alertMutationRetry.retry(3, busy)).toBe(false);
  expect(alertMutationRetry.retryDelay(0, busy)).toBe(2000);
  answer(409, { error: { code: 'alert_no_channel', message: 'No channel' } });
  const refused = await alertsApi.test('demo', 'rule_1').catch((error: unknown) => error);
  expect(alertMutationRetry.retry(0, refused)).toBe(false);
  expect(alertErrorText(refused)).toContain('cannot send to any of its recipients');
});
