import { eventDetailSchema, historyHorizonSchema, searchResponseSchema, viewerTokenResponseSchema } from '@logbird/contracts';
import { createHistory, createViewerClient, type ReadScope } from '@logbird/embed';
import { createViewerToken } from '@logbird/embed/server';
import { expect, it } from 'vitest';
import { fictionalEvents } from './events';
import { fictionalApi } from './fictional-api';

const endpoint = 'http://localhost:4741';
function setup(scope: ReadScope) {
  const api = fictionalApi(fictionalEvents(Date.now()), 'http://localhost:4740');
  const send: typeof fetch = async (input, init) => api.request(String(input), init);
  const getToken = () => createViewerToken({ endpoint, readKey: fictionalApi.readKey, scope, fetch: send });
  return { send, getToken, client: createViewerClient({ endpoint, getToken, fetch: send }) };
}

it('answers like the Logbird contracts say', async () => {
  const { send, getToken } = setup({ tenantId: 'biz_atlas' });
  const issued = viewerTokenResponseSchema.parse(await getToken());
  const read = async (path: string) => (await send(`${endpoint}${path}`, { headers: { Authorization: `Bearer ${issued.token}` } })).json();
  const { data } = searchResponseSchema.parse(await read('/v1/events?limit=100'));
  expect(data.length).toBeGreaterThan(60);
  eventDetailSchema.parse(await read(`/v1/events/${data[0]?.id}`));
  historyHorizonSchema.parse(await read('/v1/project'));
  expect((await send(`${endpoint}/v1/project`, { headers: { Authorization: 'Bearer lbv1.no.no' } })).status).toBe(401);
});

it('pages through the whole history of one tenant once', async () => {
  const { client } = setup({ tenantId: 'biz_atlas' });
  const history = createHistory(client, { kind: 'activity', period: 'all' }, { pageSize: 20 });
  await history.refresh();
  const counted = history.getState().total;
  while (history.getState().hasMore) await history.loadMore();
  const { events, error } = history.getState();
  expect(error).toBeNull();
  expect(events).toHaveLength(counted);
  expect(new Set(events.map((event) => event.id)).size).toBe(counted);
  expect(events.every((event) => event.tenant?.id === 'biz_atlas')).toBe(true);
});

it('hides masked fields before they leave the API', async () => {
  const { client } = setup({ tenantId: 'biz_atlas', mask: ['ip', 'user_agent', 'actor_email'] });
  const { data } = await client.search({ limit: 100 });
  expect(JSON.stringify(data)).not.toMatch(/203\.0\.113|Mozilla|Firefox|lina@example/);
});
