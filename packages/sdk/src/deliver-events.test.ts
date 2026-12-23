import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { deliverEvents, eventPreparer, samePayload } from './delivery';

let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
});
async function listen(handler: RequestListener) {
  server = createServer(handler);
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: 'fictional', timeoutMs: 2000 };
}
const answer = async (status: number, body: unknown, headers = {}) =>
  listen((_request, response) => response.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body)));
const events = ['a', 'b', 'c'].map((id) => ({ id, body: JSON.stringify({ id, action: 'room.updated' }) }));
const states = (outcomes: { state: string }[]) => outcomes.map(({ state }) => state);

describe('eventPreparer', () => {
  it('fixes the id, time, defaults and redaction in the stored JSON', () => {
    const { id, body } = eventPreparer({ defaults: { environment: 'test', context: { requestId: 'r1' } } })({
      id: ' booking-1 ',
      action: 'booking.updated',
      context: { operationId: 'op1' },
      metadata: { password: 'fictional-secret', guest: 'لينا' },
    });
    const sent = JSON.parse(body);
    expect(id).toBe('booking-1');
    expect(sent).toMatchObject({ id, environment: 'test', context: { requestId: 'r1', operationId: 'op1' }, metadata: { guest: 'لينا' } });
    expect(Date.parse(sent.occurredAt)).not.toBeNaN();
    expect(body).not.toContain('fictional-secret');
  });

  it.each([
    ['a missing action', { id: 'x' }, 'event_invalid'],
    ['a blank id', { id: ' ', action: 'a' }, 'event_invalid'],
    ['a NUL in the id', { id: 'a\0b', action: 'a' }, 'event_invalid'],
    ['an unpaired surrogate in the id', { id: '\ud800', action: 'a' }, 'event_invalid'],
    ['an id over 256 characters', { id: 'x'.repeat(257), action: 'a' }, 'event_invalid'],
    ['an event over 256 KB', { action: 'a', metadata: { text: 'é'.repeat(140_000) } }, 'event_too_large'],
  ])('refuses %s', (_name, event, code) => {
    expect(() => eventPreparer()(event as never)).toThrowError(expect.objectContaining({ code }));
  });
});

describe('deliverEvents', () => {
  it('sends the stored bytes and reads one outcome per event', async () => {
    let received = '';
    const options = await listen((request, response) => {
      request.on('data', (chunk) => {
        received += chunk;
      });
      request.on('end', () =>
        response.end(
          JSON.stringify({
            accepted: 2,
            ids: ['a', 'c'],
            rejected: [{ index: 1, code: 'duplicate_id_conflict', reason: 'duplicate_id_conflict: …' }],
            warnings: [{ index: 2, code: 'outside_retention', reason: '…' }],
          }),
        ),
      );
    });
    expect(await deliverEvents(options, events)).toEqual({
      outcomes: [
        { state: 'delivered', warnings: [] },
        { state: 'rejected', code: 'duplicate_id_conflict' },
        { state: 'delivered', warnings: ['outside_retention'] },
      ],
      failure: undefined,
      retryAfterMs: undefined,
    });
    expect(received).toBe(`{"events":[${events.map(({ body }) => body).join(',')}]}`);
  });

  it('keeps the unresolved part of a 503 unsettled', async () => {
    const options = await answer(
      503,
      {
        error: {
          code: 'ingest_pending',
          message: '…',
          details: { accepted: 1, ids: ['a'], rejected: [], warnings: [], indices: [1, 2], eventIds: ['b', 'c'] },
        },
      },
      { 'Retry-After': '7' },
    );
    const attempt = await deliverEvents(options, events);
    expect(states(attempt.outcomes)).toEqual(['delivered', 'unsettled', 'unsettled']);
    expect(attempt.failure).toMatchObject({ code: 'ingest_http_error', status: 503, serverCode: 'ingest_pending' });
    expect(attempt.retryAfterMs).toBe(7000);
  });

  it('does not treat an event the server never checked as rejected', async () => {
    const rejected = events.map((_, index) => ({ index, code: 'unverified_after_parse_failure', reason: '…' }));
    const attempt = await deliverEvents(await answer(202, { accepted: 0, ids: [], rejected, warnings: [] }), events);
    expect(states(attempt.outcomes)).toEqual(['unsettled', 'unsettled', 'unsettled']);
    expect(attempt.failure?.code).toBe('ingest_unacknowledged');
  });

  it.each([
    [401, {}, 'ingest_http_error'],
    [302, {}, 'ingest_redirect'],
    [200, 'a login page', 'ingest_unacknowledged'],
    [202, { accepted: 3, ids: ['a', 'b', 'other'], rejected: [], warnings: [] }, 'ingest_unacknowledged'],
  ])('settles nothing on %i %j', async (status, body, code) => {
    const attempt = await deliverEvents(await answer(status, body), events);
    expect(states(attempt.outcomes)).toEqual(['unsettled', 'unsettled', 'unsettled']);
    expect(attempt.failure).toMatchObject({ code, status });
  });

  it('settles nothing when the response never comes or the connection closes', async () => {
    const silent = await deliverEvents({ ...(await listen(() => undefined)), timeoutMs: 100 }, events);
    expect(silent.failure?.code).toBe('ingest_timeout');
    server?.closeAllConnections();
    server?.close();
    const closed = await deliverEvents(await listen((request) => request.socket.destroy()), events);
    expect(closed.failure?.code).toBe('ingest_request_failed');
    expect(states(closed.outcomes)).toEqual(['unsettled', 'unsettled', 'unsettled']);
  });
});

it('compares payloads by value, with exact numbers', () => {
  expect(samePayload('{"a":1e3,"b":[1,"x"],"c":{"d":null}}', { c: { d: null }, b: [1, 'x'], a: 1000 })).toBe(true);
  expect(samePayload('{"a":1}', { a: '1' })).toBe(false);
  expect(samePayload('{"b":[1,2]}', { b: [2, 1] })).toBe(false);
  expect(samePayload('{"a":1}', { a: 1, b: null })).toBe(false);
});
