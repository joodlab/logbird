import { createHistory, createMemoryClient, type HistorySource } from '@logbird/embed';
import { describe, expect, it } from 'vitest';
import { DEMO_ACTIVITY, DEMO_RECORD, demoSearchOf, demoViewOf, isNestedDemoSearch, readDemoSearch } from '../lib/demo-view';
import { demo, demoContent, demoEvents, demoScope } from './demo';

const NOW = Date.parse('2026-12-27T12:00:00Z');

describe('the demo sample', () => {
  const events = demoEvents(NOW);

  it('is the nine events the page says it reads, all in one customer account and in the past', () => {
    expect(events).toHaveLength(9);
    expect(demo.embed.body).toContain('nine sample events');
    expect(new Set(events.map((event) => event.id)).size).toBe(events.length);
    for (const event of events) {
      expect(event.tenant?.id, event.id).toBe(demoScope.tenantId);
      expect(Date.parse(event.timestamp), event.id).toBeLessThan(NOW);
      const parent = event.context.parentEventId;
      if (parent)
        expect(
          events.map((other) => other.id),
          event.id,
        ).toContain(parent);
    }
  });

  it('answers the views the page links to: the booking, all activity and each category', async () => {
    const client = createMemoryClient(events, { scope: demoScope });
    const count = async (source: HistorySource) => {
      const history = createHistory(client, source);
      await history.refresh();
      expect(history.getState().status).toBe('ready');
      return history.getState().events.length;
    };
    const booking = await count({ kind: 'record', record: demo.record });
    expect(booking).toBeGreaterThan(1);
    expect(booking).toBeLessThan(events.length);
    expect(await count({ kind: 'activity' })).toBe(events.length);
    for (const category of demo.categories) {
      expect(await count({ kind: 'activity', actions: category.actions }), category.label).toBeGreaterThan(0);
    }
  });
});

describe('the demo words', () => {
  it('never call the kit released, and link to its guide only while the source is public', () => {
    const state = { repoPublic: true, cloudOpen: false, scopedReadLive: true };
    const open = demoContent({ ...state, githubUrl: 'https://github.example.test/acme/logbird/' }).embed;
    const closed = demoContent({ ...state, repoPublic: false }).embed;
    expect(open.limit).toBe('`@logbird/embed` is not in a published release yet. Build it from a checkout of the repository.');
    expect(open.guide?.href).toBe('https://github.example.test/acme/logbird/tree/master/packages/embed#readme');
    expect(closed.limit).toBe('`@logbird/embed` is not in a published release yet.');
    expect(closed.guide).toBeUndefined();
  });
});

describe('the demo view in the URL', () => {
  it('opens the sample booking without parameters, and drops parameters that name no view', () => {
    expect(demoViewOf(readDemoSearch({}))).toEqual({ kind: 'record', record: demo.record });
    expect(readDemoSearch({ view: 'nothing', id: 'x' })).toEqual({});
    expect(readDemoSearch({ view: 'record', id: 'pay_1' })).toEqual({});
    expect(readDemoSearch({ view: 'actor' })).toEqual({});
    expect(readDemoSearch({ view: 'activity', id: 'x', other: 1 })).toEqual({ view: 'activity' });
    // The router parses search values as JSON, so an id of digits arrives as a number.
    expect(readDemoSearch({ view: 'event', id: 1042 })).toEqual({ view: 'event', id: '1042' });
  });

  it('offers Back on the views opened inside the history, not on the two the page starts from', () => {
    expect(isNestedDemoSearch(DEMO_RECORD)).toBe(false);
    expect(isNestedDemoSearch(DEMO_ACTIVITY)).toBe(false);
    for (const search of [
      { view: 'event', id: 'evt_fee_charged' },
      { view: 'actor', id: 'usr_pia' },
      { view: 'record', type: 'payment', id: 'pay_1' },
    ]) {
      expect(isNestedDemoSearch(readDemoSearch(search)), search.view).toBe(true);
    }
  });

  it('gives every view a URL that opens the same view', () => {
    const views = [
      { kind: 'activity' },
      { kind: 'record', record: { type: demo.record.type, id: demo.record.id } },
      { kind: 'record', record: { type: 'payment', id: 'pay_1' } },
      { kind: 'actor', actorId: 'usr_pia' },
      { kind: 'operation', operationId: 'op_cancel_bk_1042' },
      { kind: 'event', eventId: 'evt_fee_charged' },
    ] as const;
    for (const view of views) {
      const search = readDemoSearch({ ...demoSearchOf(view) });
      const opened = demoViewOf(search);
      expect(opened.kind, view.kind).toBe(view.kind);
      expect(demoSearchOf(opened), view.kind).toEqual(search);
    }
    expect(demoSearchOf({ kind: 'record', record: demo.record })).toEqual({});
  });
});
