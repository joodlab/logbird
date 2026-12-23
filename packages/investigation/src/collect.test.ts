import type { AuditEvent } from '@logbird/sdk/read';
import { describe, expect, it } from 'vitest';
import { collectEvidence } from './collect';
import { booking, day, event, scope } from './fixtures';

type Answer = (url: URL) => { status?: number; body?: unknown } | Promise<never>;
/** Records every request and answers it from `routes`; the real SDK does the reading. */
function reader(answer: Answer) {
  const requests: URL[] = [];
  const fetch = (async (input: URL) => {
    const url = new URL(input);
    requests.push(url);
    const { status = 200, body = null } = await answer(url);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof globalThis.fetch;
  return { requests, options: { endpoint: 'https://audit.example.invalid', readKey: 'lb_read_fixture', fetch } };
}
const horizon = { retentionDays: 90, oldestEventAt: day(1) };
const page = (url: URL, data: AuditEvent[], nextCursor: string | null = null) => ({
  body: { data, nextCursor, total: data.length, tookMs: 1, range: { from: url.searchParams.get('from'), to: url.searchParams.get('to') } },
});
const query = (url: URL) => url.searchParams.get('q') ?? '';

describe('collectEvidence', () => {
  it('limits every search to the tenant and environment, over the whole readable history', async () => {
    const start = event({ id: 'evt "1"', at: day(2), operation: 'op*1', parent: 'root' });
    const { requests, options } = reader((url) => {
      if (url.pathname === '/v1/project') return { body: horizon };
      if (url.pathname === '/v1/events/root') return { status: 404 };
      return page(url, query(url).includes('record:') ? [start] : []);
    });
    const result = await collectEvidence(options, { scope, records: [booking] });
    const searches = requests.filter((url) => url.pathname === '/v1/events');
    expect(searches.map(query)).toEqual([
      '(env:"production") AND record:"booking:bkg_1" AND tenant:"biz_harbor"',
      '(env:"production" AND operation:"op\\*1") AND tenant:"biz_harbor"',
      '(env:"production" AND parent:("evt \\"1\\"")) AND tenant:"biz_harbor"',
    ]);
    for (const url of searches) expect([url.searchParams.get('from'), url.searchParams.get('to')]).toEqual([day(1), '2299-12-31T23:59:59.999Z']);
    expect(result).toMatchObject({ horizon, unavailable: ['root'] });
    expect(result.reads.map((read) => [read.selector.kind, read.complete])).toEqual([
      ['record', true],
      ['operation', true],
      ['event', true],
      ['children', true],
    ]);
  });

  it('keeps what a failed read returned and says it is incomplete', async () => {
    const { options } = reader((url) => {
      if (url.pathname === '/v1/project') return { body: horizon };
      return url.searchParams.has('cursor') ? { status: 503 } : page(url, [event({ id: 'evt_1' })], 'next');
    });
    const result = await collectEvidence(options, { scope, records: [booking], rounds: 0 });
    expect(result.events.map(({ id }) => id)).toEqual(['evt_1']);
    expect(result.reads).toMatchObject([{ complete: false, reason: 'read_http_error' }]);
  });

  it('reports reads and events past its limits', async () => {
    const { options, requests } = reader((url) =>
      url.pathname === '/v1/project' ? { body: horizon } : page(url, [event({ id: 'evt_1' }), event({ id: 'evt_2' })]),
    );
    const events = await collectEvidence(options, { scope, records: [booking], maxEvents: 1, rounds: 0 });
    expect(events).toMatchObject({ events: [{ id: 'evt_1' }], reads: [{ complete: false, reason: 'event_limit' }] });
    const before = requests.length;
    const reads = await collectEvidence(options, { scope, records: [booking], maxReads: 1 });
    expect(reads.reads.map((read) => read.reason)).toEqual([undefined, 'read_limit']);
    expect(requests.length - before).toBe(2);
  });

  it('drops another tenant from an event read by id', async () => {
    const foreign = event({ id: 'root', tenant: 'biz_other' });
    const detail = (own: AuditEvent, parents: AuditEvent[]) => ({ body: { event: own, parents, payload: null, childCount: 0, operationSize: 0 } });
    const { options } = reader((url) => {
      if (url.pathname === '/v1/project') return { body: horizon };
      if (url.pathname === '/v1/events/evt') return detail(event({ id: 'evt', parent: 'root' }), [foreign]);
      if (url.pathname === '/v1/events/root') return detail(foreign, []);
      return page(url, []);
    });
    const result = await collectEvidence(options, { scope, events: ['evt'] });
    expect(result.events.map(({ id }) => id)).toEqual(['evt']);
    expect(result.unavailable).toEqual(['root']);
  });

  it('refuses a request it cannot bound', async () => {
    const { options, requests } = reader(() => ({ status: 404 }));
    await expect(collectEvidence(options, { scope: { ...scope, tenant: '' }, records: [booking] })).rejects.toThrow(TypeError);
    await expect(collectEvidence(options, { scope })).rejects.toThrow(TypeError);
    expect(requests).toEqual([]);
    await expect(collectEvidence(options, { scope, records: [booking] })).rejects.toMatchObject({ code: 'read_http_error' });
    await expect(collectEvidence(options, { scope, records: [booking], range: { from: '2026-11-01T00:00:00' } })).rejects.toThrow(/time zone/);
  });

  it('stops at once when aborted', async () => {
    const controller = new AbortController();
    const { options } = reader((url) => {
      if (url.pathname === '/v1/project') return { body: horizon };
      controller.abort();
      return page(url, []);
    });
    await expect(collectEvidence(options, { scope, records: [booking], signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
