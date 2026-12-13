// Database schema is a prerequisite. Tests never migrate implicitly: opt in with
// CLICKHOUSE_TEST_MIGRATE=1, or deploy schema in a separately coordinated command.
import { randomUUID } from 'node:crypto';
import {
  entityListResponseSchema,
  entityProfileSchema,
  eventDetailSchema,
  eventSchema,
  facetResponseSchema,
  fieldsResponseSchema,
  histogramResponseSchema,
  overviewResponseSchema,
  searchResponseSchema,
} from '@logbird/contracts';
import { expect, it } from 'vitest';
import {
  createClickHouseClient,
  entityProfile,
  exportEvents,
  facets,
  getEvent,
  histogram,
  insertEvents,
  listEntities,
  listFields,
  liveEvents,
  migrate,
  normalizeEvent,
  operationEvents,
  overview,
  projectStats,
  purgeProject,
  searchEvents,
} from './index';

it.runIf(process.env.CLICKHOUSE_URL)(
  'real ClickHouse: contracts, pagination, tenancy, rollups and purge',
  async () => {
    const ch = createClickHouseClient(),
      p = `test-${randomUUID()}`,
      other = `test-${randomUUID()}`,
      now = new Date(),
      from = new Date(now.getTime() - 3_600_000).toISOString(),
      to = new Date(now.getTime() + 1000).toISOString();
    const input = {
      action: 'hotel.updated',
      occurredAt: new Date(now.getTime() - 10_000).toISOString(),
      actor: { id: 'u', name: 'Demo', type: 'user', email: 'demo@example.test' },
      impersonator: { id: 'support' },
      executor: { id: 'crm', name: 'CRM worker', type: 'worker', jobId: 'job-1' },
      tenant: { id: 'biz', name: 'Example' },
      targets: [{ type: 'hotel', id: 'h', name: 'Hotel' }],
      metadata: { plan: 'pro' },
      context: { operationId: 'op' },
    };
    try {
      if (process.env.CLICKHOUSE_TEST_MIGRATE === '1') await migrate(ch);
      for (const projectId of [p, other]) {
        const rows = [
          { ...input, id: 'root', occurredAt: new Date(now.getTime() - 20_000).toISOString() },
          { ...input, id: 'child', context: { operationId: 'op', parentEventId: 'root' }, outcome: 'failure' },
        ].map((e) => normalizeEvent(e, { projectId, receivedAt: now }));
        await insertEvents(
          ch,
          rows.flatMap((r) => (r.ok ? [r.row] : [])),
        );
      }
      const arrived = await liveEvents(ch, p, { since: new Date(now.getTime() - 1000).toISOString(), limit: 20 });
      expect(arrived.map((e) => e.id).sort()).toEqual(['child', 'root']);
      for (const [field, label] of [
        ['actor', 'Demo'],
        ['tenant', 'Example'],
        ['executor', 'CRM worker'],
        ['target', 'Hotel'],
      ]) {
        const result = await facets(ch, p, { from, to, field: field ?? 'actor', limit: 10 });
        expect(result.values[0]?.label).toBe(label);
        expect(result.values[0]?.count).toBe(2);
      }
      for (const query of [
        'impersonator:support',
        'actor.email:demo@example.test',
        'tenant.name:Example',
        'executor.name:"CRM worker"',
        'job:job-1',
        'parent:root OR id:root',
      ]) {
        expect((await searchEvents(ch, p, { from, to, q: query, limit: 20, order: 'desc' })).total).toBe(2);
      }
      const empty = await histogram(ch, p, { from: '2020-01-01T00:00:00Z', to: '2020-01-01T00:03:00Z', interval: 60 });
      expect(empty.buckets.map((b) => b.total)).toEqual([0, 0, 0]);
      const q = { from, to, limit: 1, order: 'desc' as const };
      const page = searchResponseSchema.parse(await searchEvents(ch, p, q));
      expect(page.total).toBe(2);
      expect(page.data).toHaveLength(1);
      expect(page.nextCursor).toBeTruthy();
      const second = await searchEvents(ch, p, { ...q, cursor: page.nextCursor ?? undefined });
      expect(second.data[0]?.id).not.toBe(page.data[0]?.id);
      expect(second.nextCursor).toBeNull();
      const detail = eventDetailSchema.parse(await getEvent(ch, p, 'child'));
      expect(detail.parents.map((e) => e.id)).toEqual(['root']);
      expect(detail.operationSize).toBe(2);
      expect(detail).toMatchObject({ childCount: 0, childFirstAt: null, childLastAt: null });
      expect(await getEvent(ch, p, 'root')).toMatchObject({ childCount: 1, childFirstAt: input.occurredAt, childLastAt: input.occurredAt });
      expect(await getEvent(ch, p, 'missing')).toBeNull();
      for (const e of await liveEvents(ch, p, { since: from, limit: 20 })) eventSchema.parse(e);
      expect(histogramResponseSchema.parse(await histogram(ch, p, { from, to })).buckets.reduce((n, b) => n + b.total, 0)).toBe(2);
      expect(facetResponseSchema.parse(await facets(ch, p, { from, to, field: 'action', limit: 10 })).values[0]?.count).toBe(2);
      expect(overviewResponseSchema.parse(await overview(ch, p, { from, to })).kpis.events).toBe(2);
      expect(entityListResponseSchema.parse(await listEntities(ch, p, { kind: 'actor', limit: 25 })).data[0]?.events).toBe(2);
      expect(entityProfileSchema.parse(await entityProfile(ch, p, 'actor', 'u', { from, to })).outcomes.failure).toBe(1);
      expect(fieldsResponseSchema.parse(await listFields(ch, p, { from, to })).data.some((f) => f.key === 'attr.metadata.plan')).toBe(true);
      expect(await operationEvents(ch, p, 'op')).toHaveLength(2);
      const lines: unknown[] = [];
      for await (const line of exportEvents(ch, p, { from, to, format: 'jsonl' })) lines.push(JSON.parse(line));
      expect(lines).toHaveLength(2);
      expect((await projectStats(ch, [p, other]))[p]?.eventsLast24h).toBe(2);
      await purgeProject(ch, p, new Date(now.getTime() - 15_000));
      expect((await listEntities(ch, p, { kind: 'actor', limit: 25 })).data[0]?.events).toBe(1);
      expect((await overview(ch, p, { from, to })).kpis.events).toBe(1);
      await purgeProject(ch, p);
      expect((await searchEvents(ch, p, q)).total).toBe(0);
      expect((await searchEvents(ch, other, q)).total).toBe(2);
      expect((await listEntities(ch, p, { kind: 'actor', limit: 25 })).data).toEqual([]);
    } finally {
      await purgeProject(ch, p);
      await purgeProject(ch, other);
      await ch.close();
    }
  },
  // Two body purges plus two finally purges (~20 s/events deletion on the shared 2-slot pool); measured 96.6 s with passing assertions.
  180_000,
);

it.runIf(process.env.CLICKHOUSE_URL)(
  'live tail dedupes event IDs across late event timestamps',
  async () => {
    const ch = createClickHouseClient();
    const p = `test-live-${randomUUID()}`;
    const receivedAt = new Date();
    try {
      for (const occurredAt of ['2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z']) {
        const normalized = normalizeEvent({ id: 'same-id', action: 'late.event', occurredAt }, { projectId: p, receivedAt });
        if (!normalized.ok) throw new Error(normalized.reason);
        await insertEvents(ch, [normalized.row]);
      }
      const result = await liveEvents(ch, p, { since: new Date(receivedAt.getTime() - 1000).toISOString(), limit: 20 });
      expect(result.map((event) => event.id)).toEqual(['same-id']);
      const empty = await liveEvents(ch, p, { since: new Date(receivedAt.getTime() + 1000).toISOString(), limit: 20 });
      expect(empty).toEqual([]);
    } finally {
      await purgeProject(ch, p);
      await ch.close();
    }
  },
  60_000,
);

it.runIf(process.env.CLICKHOUSE_URL)(
  'field:* matches only events where the field is present',
  async () => {
    const ch = createClickHouseClient();
    const p = `test-presence-${randomUUID()}`;
    const now = Date.now();
    const from = new Date(now - 3_600_000).toISOString(),
      to = new Date(now + 1000).toISOString();
    try {
      const events = [
        { id: 'a', action: 'x', actor: { id: 'u1' }, impersonator: { id: 'support' }, metadata: { plan: 'pro' }, context: { parentEventId: 'c' } },
        { id: 'b', action: 'x', actor: { id: 'u1' }, executor: { id: 'w', jobId: '7' }, metadata: { plan: '' } },
        { id: 'c', action: 'x', tenant: { id: 't1' }, targets: [{ type: 'hotel', id: 'h1' }] },
      ];
      await insertEvents(
        ch,
        events.flatMap((e, i) => {
          const r = normalizeEvent({ ...e, occurredAt: new Date(now - 10_000 - i).toISOString() }, { projectId: p, receivedAt: new Date(now) });
          return r.ok ? [r.row] : [];
        }),
      );
      const ids = async (q: string) => (await searchEvents(ch, p, { from, to, q, limit: 20, order: 'desc' })).data.map((e) => e.id).sort();
      expect(await ids('impersonator:*')).toEqual(['a']);
      expect(await ids('-impersonator:*')).toEqual(['b', 'c']);
      expect(await ids('actor:*')).toEqual(['a', 'b']);
      expect(await ids('tenant:*')).toEqual(['c']);
      expect(await ids('executor:*')).toEqual(['b']);
      expect(await ids('job:*')).toEqual(['b']);
      expect(await ids('parent:*')).toEqual(['a']);
      expect(await ids('target:*')).toEqual(['c']);
      expect(await ids('attr.metadata.plan:*')).toEqual(['a']);
      expect(await ids('impersonator:sup*')).toEqual(['a']);
    } finally {
      await purgeProject(ch, p);
      await ch.close();
    }
  },
  60_000,
);

it.runIf(process.env.CLICKHOUSE_URL)(
  'entity directories order by activity and page without gaps for every sort',
  async () => {
    const ch = createClickHouseClient();
    const p = `test-entities-${randomUUID()}`;
    const now = Date.now();
    // u3 is the most active; u1/u2 tie on events and are separated by recency; names reverse the id order.
    const plan: [string, string, number, number][] = [
      ['u1', 'Zed', 2, 50_000],
      ['u2', 'Yara', 2, 20_000],
      ['u3', 'Xavier', 5, 40_000],
      ['u4', 'Wanda', 1, 10_000],
      ['u5', '', 1, 30_000],
    ];
    try {
      const rows = plan.flatMap(([id, name, count, age]) =>
        Array.from({ length: count }, (_, i) => {
          const r = normalizeEvent(
            { id: `${id}-${i}`, action: 'x', occurredAt: new Date(now - age - i * 1000).toISOString(), actor: { id, name, type: 'user' } },
            { projectId: p, receivedAt: new Date(now) },
          );
          if (!r.ok) throw new Error(r.reason);
          return r.row;
        }),
      );
      await insertEvents(ch, rows);
      const all = async (sort: 'events' | 'lastSeen' | 'name') => {
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = entityListResponseSchema.parse(await listEntities(ch, p, { kind: 'actor', limit: 2, sort, cursor }));
          seen.push(...page.data.map((e) => e.id));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return seen;
      };
      expect(await all('events')).toEqual(['u3', 'u2', 'u1', 'u4', 'u5']);
      expect(await all('lastSeen')).toEqual(['u4', 'u2', 'u5', 'u3', 'u1']);
      expect(await all('name')).toEqual(['u5', 'u4', 'u3', 'u2', 'u1']);
      expect((await listEntities(ch, p, { kind: 'actor', limit: 25 })).data.map((e) => e.id)).toEqual(['u3', 'u2', 'u1', 'u4', 'u5']);
      const first = await listEntities(ch, p, { kind: 'actor', limit: 2, sort: 'events' });
      await expect(listEntities(ch, p, { kind: 'actor', limit: 2, sort: 'name', cursor: first.nextCursor ?? '' })).rejects.toThrow('Invalid cursor');
    } finally {
      await purgeProject(ch, p);
      await ch.close();
    }
  },
  60_000,
);

it.runIf(process.env.CLICKHOUSE_URL)(
  'entity search ranks an exact id, then id prefix, name prefix, substring and fuzzy, before activity',
  async () => {
    const ch = createClickHouseClient();
    const p = `test-entity-search-${randomUUID()}`;
    const now = Date.now();
    let n = 0;
    const event = (
      count: number,
      e: { tenant?: { id: string; name?: string }; actor?: { id: string; name?: string }; targets?: { type: string; id: string; name?: string }[] },
    ) =>
      Array.from({ length: count }, () => {
        n += 1;
        const r = normalizeEvent(
          { id: `e${n}`, action: 'x', occurredAt: new Date(now - n * 1000).toISOString(), actor: { id: 'u', type: 'user' }, ...e },
          { projectId: p, receivedAt: new Date(now) },
        );
        if (!r.ok) throw new Error(r.reason);
        return r.row;
      });
    try {
      await insertEvents(ch, [
        // The searched-for tenant is quiet and unnamed; busier near-matches must not push it out of a short list.
        ...event(1, { tenant: { id: 'biz_27' } }),
        ...event(2, { tenant: { id: 'biz_270', name: 'Rimal Crescent' } }),
        ...event(9, { tenant: { id: 'biz_2', name: 'Rawda Suites' } }),
        ...event(8, { tenant: { id: 'biz_7', name: 'Marsa Lantern Suites' } }),
        ...event(7, { tenant: { id: 'biz_1', name: 'Dar Al Wafa' } }),
        ...event(6, { tenant: { id: 'biz_3', name: 'Qamar Dunes' } }),
        ...event(9, { actor: { id: 'crm-hourly-biz_7', name: 'Hourly scheduler - Marsa Lantern Suites' } }),
        ...event(1, { actor: { id: 'usr_131', name: 'Sophie Patel' } }),
        ...event(9, { actor: { id: 'usr_1', name: 'Noura Al-Harbi' } }),
        ...event(8, { actor: { id: 'usr_13', name: 'Omar Kapoor' } }),
        ...event(1, { targets: [{ type: 'article', id: 'article_27_2', name: 'Umrah Season Packages' }] }),
        ...event(9, { targets: [{ type: 'website', id: 'web_27_2', name: 'darb-pearl-residences.example.com' }] }),
        ...event(9, { targets: [{ type: 'article', id: 'article_1_2', name: 'Umrah Packages' }] }),
        // Colons: tenants whose ids merely end in `biz_27` are not it; a record type may itself contain a colon.
        ...['a', 'b', 'c', 'd'].flatMap((x) => event(5, { tenant: { id: `${x}:biz_27` } })),
        ...event(1, { targets: [{ type: 'catalog:item', id: 'item_99_1', name: 'Catalog item' }] }),
        ...event(9, { targets: [{ type: 'post', id: 'item_99_10', name: 'Busier post' }] }),
      ]);
      const ids = async (kind: 'actor' | 'tenant' | 'target', q: string, limit = 4) =>
        entityListResponseSchema.parse(await listEntities(ch, p, { kind, q, limit })).data.map((e) => e.id);
      // Exact id first, whatever the activity and the cap; an id prefix next.
      expect((await ids('tenant', 'biz_27')).slice(0, 2)).toEqual(['biz_27', 'biz_270']);
      expect(await ids('tenant', 'BIZ_27', 1)).toEqual(['biz_27']);
      expect(await ids('actor', 'usr_131', 1)).toEqual(['usr_131']);
      // Case variants are exact too, but the literal id always leads: four busier `Biz_27`-style tenants never push it out.
      await insertEvents(
        ch,
        ['Biz_27', 'bIz_27', 'biZ_27', 'BIZ_27'].flatMap((id, i) => event(i + 2, { tenant: { id } })),
      );
      expect((await ids('tenant', 'biz_27', 4))[0]).toBe('biz_27');
      expect((await ids('tenant', 'BIZ_27', 1))[0]).toBe('BIZ_27');
      // A record stored without a type (`:7`) is found by its bare id, even as a one-character search.
      await insertEvents(ch, event(1, { targets: [{ id: '7' } as { type: string; id: string }] }));
      expect(await ids('target', '7', 1)).toEqual([':7']);
      // Only a record loses its own type prefix: four busier `x:biz_27` tenants never push out the exact `biz_27`.
      expect(await ids('tenant', 'biz_27', 1)).toEqual(['biz_27']);
      expect(await ids('target', 'item_99_1', 1)).toEqual(['catalog:item:item_99_1']);
      // Targets are stored as type:id; the bare id is an exact match too.
      expect(await ids('target', 'article_27_2', 1)).toEqual(['article:article_27_2']);
      // A name prefix beats a busier entity that only contains the words.
      expect(await ids('tenant', 'Marsa', 1)).toEqual(['biz_7']);
      expect(await ids('actor', 'marsa')).toContain('crm-hourly-biz_7');
      // One or two characters match only what starts with them (ids, a record's bare id, names), exact first.
      expect(await ids('tenant', 'bi')).toEqual(expect.arrayContaining(['biz_2']));
      expect(await ids('tenant', 'Ma', 1)).toEqual(['biz_7']);
      expect(await ids('actor', 'rs')).toEqual([]);
      // A renamed entity keeps its whole history: 99 events as "Marsa North", then one as "Marsa Main", in separate inserts
      // (separate rollup parts). Wherever it is found, its count, first sighting and paging stay whole.
      await insertEvents(ch, event(99, { actor: { id: 'act_renamed', name: 'Marsa North' } }));
      await insertEvents(ch, event(1, { actor: { id: 'act_renamed', name: 'Marsa Main' } }));
      await insertEvents(ch, event(10, { actor: { id: 'act_annex', name: 'Marsa Annex' } }));
      // Both names share a prefix so its result is stable even while rollup parts merge. A match on just one
      // part must also return the entire count, whichever name the rollup currently shows.
      for (const q of ['North', 'Main']) {
        const renamed = (await listEntities(ch, p, { kind: 'actor', q, limit: 25 })).data.find((e) => e.id === 'act_renamed');
        if (renamed) expect(renamed.events, q).toBe(100);
      }
      for (const q of ['Ma', 'Marsa', 'act_renamed']) {
        const found = entityListResponseSchema.parse(await listEntities(ch, p, { kind: 'actor', q, limit: 25 })).data;
        const renamed = found.find((e) => e.id === 'act_renamed');
        expect(renamed?.events, q).toBe(100);
        // Paging one at a time returns the same entities as one page: nothing skipped, nothing repeated.
        const paged: string[] = [];
        let next: string | undefined;
        do {
          const page = entityListResponseSchema.parse(await listEntities(ch, p, { kind: 'actor', q, limit: 1, cursor: next }));
          paged.push(...page.data.map((e) => e.id));
          next = page.nextCursor ?? undefined;
        } while (next);
        expect(paged, q).toEqual(found.map((e) => e.id));
      }
      expect((await listEntities(ch, p, { kind: 'actor', q: 'act_renamed', limit: 1 })).data[0]?.events).toBe(100);
      // Without a search, the directory order is unchanged (most active first).
      expect((await listEntities(ch, p, { kind: 'tenant', limit: 2 })).data.map((e) => e.id)).toEqual(['biz_2', 'biz_7']);
      // A search pages by rank, then activity, without gaps or repeats; its cursor only fits a search.
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = entityListResponseSchema.parse(await listEntities(ch, p, { kind: 'tenant', q: 'biz_2', limit: 1, cursor }));
        seen.push(...page.data.map((e) => e.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      // biz_2 is exact; every other match is an id prefix (biz_27, biz_270 and the case variants), busiest first. Paging one
      // at a time returns exactly the one-page order.
      const whole = entityListResponseSchema.parse(await listEntities(ch, p, { kind: 'tenant', q: 'biz_2', limit: 25 })).data;
      expect(whole[0]?.id).toBe('biz_2');
      // Then the id prefixes (any case), busiest first, before the ids that only contain it (`a:biz_27`).
      const prefixes = whole.slice(1).filter((e) => e.id.toLowerCase().startsWith('biz_2'));
      expect(whole.slice(1, 1 + prefixes.length)).toEqual(prefixes);
      expect(prefixes.map((e) => e.events)).toEqual(prefixes.map((e) => e.events).sort((a, b) => b - a));
      expect(whole.slice(1 + prefixes.length).every((e) => !e.id.toLowerCase().startsWith('biz_2'))).toBe(true);
      expect(whole.map((e) => e.id)).toEqual(expect.arrayContaining(['biz_27', 'biz_270', 'BIZ_27']));
      expect(seen).toEqual(whole.map((e) => e.id));
      expect(new Set(seen).size).toBe(seen.length);
      const searched = await listEntities(ch, p, { kind: 'tenant', q: 'biz', limit: 1 });
      await expect(listEntities(ch, p, { kind: 'tenant', limit: 1, cursor: searched.nextCursor ?? '' })).rejects.toThrow('Invalid cursor');
    } finally {
      await purgeProject(ch, p);
      await ch.close();
    }
  },
  60_000,
);

it.runIf(process.env.CLICKHOUSE_URL)(
  'an exact id lists one entity whatever its type: an empty-type record that busier records crowd out of a search (#285)',
  async () => {
    const ch = createClickHouseClient();
    const p = `test-entity-exact-id-${randomUUID()}`;
    const now = Date.now();
    let n = 0;
    const event = (count: number, e: { actor?: { id: string }; targets?: { type?: string; id: string }[] }) =>
      Array.from({ length: count }, () => {
        n += 1;
        const occurredAt = new Date(now - n * 1000).toISOString();
        const r = normalizeEvent(
          { id: `e${n}`, action: 'x', occurredAt, actor: { id: 'u', type: 'user' }, ...e },
          { projectId: p, receivedAt: new Date(now) },
        );
        if (!r.ok) throw new Error(r.reason);
        return r.row;
      });
    try {
      // The record `:7` (no type, id `7`), in two inserts (two rollup parts), and 21 busier records of other types
      // whose bare id is `:7`: each is as exact a match for `:7` as the record itself.
      const first = event(1, { targets: [{ id: '7' }] });
      await insertEvents(ch, first);
      const second = event(1, { targets: [{ id: '7' }] });
      await insertEvents(ch, [
        ...second,
        ...Array.from({ length: 21 }, (_, i) => event(3, { targets: [{ type: `t${i}`, id: ':7' }] })).flat(),
        ...event(1, { actor: { id: ':7' } }),
      ]);
      const list = async (q: Parameters<typeof listEntities>[2]) => entityListResponseSchema.parse(await listEntities(ch, p, q));

      const searched = await list({ kind: 'target', q: ':7', limit: 20 });
      expect(searched.data).toHaveLength(20);
      expect(searched.data.map((e) => e.id)).not.toContain(':7');

      const exact = await list({ kind: 'target', id: ':7', limit: 1 });
      expect(exact).toEqual({
        data: [{ kind: 'target', id: ':7', type: '', name: '', firstSeen: second[0]?.timestamp, lastSeen: first[0]?.timestamp, events: 2 }],
        nextCursor: null,
      });
      // The id is the whole stored key within its kind: never a prefix, a bare id or another kind's entity.
      expect((await list({ kind: 'target', id: 't0::7', limit: 5 })).data.map((e) => [e.id, e.type, e.events])).toEqual([['t0::7', 't0', 3]]);
      expect((await list({ kind: 'actor', id: ':7', limit: 5 })).data.map((e) => [e.kind, e.events])).toEqual([['actor', 1]]);
      for (const id of ['7', ':', ':70', '']) expect((await list({ kind: 'target', id, limit: 5 })).data, id).toEqual([]);
      // It narrows the other filters and never widens them.
      expect((await list({ kind: 'target', id: ':7', q: ':7', limit: 5 })).data.map((e) => e.id)).toEqual([':7']);
      expect((await list({ kind: 'target', id: ':7', type: 't0', limit: 5 })).data).toEqual([]);
      expect((await list({ kind: 'target', id: 't0::7', q: 'nothing-like-it', limit: 5 })).data).toEqual([]);
    } finally {
      await purgeProject(ch, p);
      await ch.close();
    }
  },
  60_000,
);
