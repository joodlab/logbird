/**
 * Bounded capacity and quota acceptance with fictional events. See docs/capacity-acceptance.md.
 *
 *   pnpm capacity                                         (own scratch databases and API processes on local services)
 *   pnpm capacity --report .tmp/capacity.json
 *   pnpm capacity --target https://HOST --confirm-host HOST      (an installation you operate, into an empty project)
 *
 * It fails when a stored, acknowledged and counted event do not agree, when a limit is passed, or when requests fail.
 * Times are reported, not judged, unless --max-p95-ms states a gate.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import type { FacetResponse, HistoryHorizon } from '@logbird/contracts';
import { generateEvents } from '@logbird/seed';
import {
  type Batch,
  batchBody,
  bounded,
  bulkBatches,
  closedLoop,
  createLoad,
  createRecorder,
  createStop,
  type LoadEvent,
  openLoop,
  requireRefusals,
  type Target,
} from './capacity-load.ts';
import { openStack, type PilotStack } from './pilots-stack.ts';

const { values } = parseArgs({
  options: {
    events: { type: 'string', default: '20000' },
    batch: { type: 'string', default: '500' },
    senders: { type: 'string', default: '4' },
    seconds: { type: 'string', default: '15' },
    writes: { type: 'string', default: '5' },
    reads: { type: 'string', default: '10' },
    'max-p95-ms': { type: 'string' },
    report: { type: 'string' },
    target: { type: 'string' },
    'confirm-host': { type: 'string' },
  },
});
const profile = {
  events: bounded('events', Number(values.events)),
  batch: bounded('batch', Number(values.batch)),
  senders: bounded('senders', Number(values.senders)),
  seconds: bounded('seconds', Number(values.seconds)),
  writesPerSecond: bounded('perSecond', Number(values.writes)),
  readsPerSecond: bounded('perSecond', Number(values.reads)),
};
const gate = values['max-p95-ms'] === undefined ? undefined : Number(values['max-p95-ms']);
if (gate !== undefined && !(gate > 0)) throw new Error('--max-p95-ms must be a positive number.');
const STEADY_BATCH = 100;
const stop = createStop();
const run = `capacity-${randomBytes(4).toString('hex')}`;
const window = { from: new Date(Date.now() - 2 * 86_400_000).toISOString(), to: new Date(Date.now() + 3_600_000).toISOString() };

/** Fictional events of this run, marked by their source. Each batch is new, so no event is a retry. */
function eventSource(count: number) {
  const events = generateEvents({ events: count, days: 1, project: run, spread: true });
  let made = 0;
  return (size: number): LoadEvent[] =>
    Array.from({ length: size }, () => {
      const next = events.next();
      assert(!next.done, 'Capacity event source exhausted');
      return { ...next.value, id: `${run}-${made++}`, source: run };
    });
}
type EventSource = ReturnType<typeof eventSource>;
const bodies = (batch: EventSource, count: number, size: number) => Array.from({ length: count }, () => batchBody(batch(size)));

/** Load the history, then write and read at a steady rate, then compare what was acknowledged with what is stored. */
async function measure(target: Target) {
  const load = createLoad(target, stop);
  const steadyBatches = profile.writesPerSecond * profile.seconds;
  const batch = eventSource(profile.events + 2 * steadyBatches * STEADY_BATCH);
  const { history, sample } = bulkBatches(batch, profile.events, profile.batch);
  const writes = createRecorder(stop);
  const startedAt = performance.now();
  await closedLoop(profile.senders, history.length, stop, async (index) => void (await load.send(history[index] as Batch, writes)));
  const seconds = (performance.now() - startedAt) / 1000;
  const bulk = { seconds: Math.round(seconds * 10) / 10, eventsPerSecond: Math.round(load.acknowledged.size / seconds), writes: writes.report() };
  const reads = load.readCases(window, sample);
  const steadyLoad = () => load.steady({ ...profile, batches: bodies(batch, stop.reason() ? 0 : steadyBatches, STEADY_BATCH), reads });
  const steady = await steadyLoad();
  const stored = async () => {
    const reply = await load.read(
      `/v1/facets?${new URLSearchParams({ ...window, field: 'source', q: `source:${JSON.stringify(run)}` })}`,
      createRecorder(stop),
    );
    assert.equal(reply.outcome, 'ok', `The stored events could not be counted: ${reply.code}`);
    return (reply.body as FacetResponse).values.reduce((sum, value) => sum + value.count, 0);
  };
  return { load, bulk, steady, steadyLoad, stored };
}

function requireHealthy(name: string, result: Awaited<ReturnType<ReturnType<typeof createLoad>['steady']>>) {
  assert.equal(result.notSent, 0, `${name}: ${result.notSent} requests were not sent because too many were open`);
  for (const [kind, { notOk, p95 }] of Object.entries({ writes: result.writes, ...result.reads })) {
    assert.deepEqual(notOk, {}, `${name}: ${kind} were not all answered`);
    if (gate !== undefined) assert(p95 !== null && p95 <= gate, `${name}: p95 of ${kind} is ${p95} ms, above the gate of ${gate} ms`);
  }
}

async function againstTarget(address: string) {
  const url = new URL(address);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  assert(url.protocol === 'https:' || local, 'A remote target must use https.');
  assert.equal(values['confirm-host'], url.host, `This sends load to ${url.host}. Repeat its name with --confirm-host.`);
  const { LOGBIRD_CAPACITY_INGEST_KEY: ingestKey, LOGBIRD_CAPACITY_READ_KEY: readKey } = process.env;
  assert(ingestKey && readKey, 'Set LOGBIRD_CAPACITY_INGEST_KEY and LOGBIRD_CAPACITY_READ_KEY: keys of one empty project made for this run.');
  const target = { endpoints: [url.origin], ingestKey, readKey };
  const horizon = await createLoad(target, createStop()).read('/v1/project', createRecorder(createStop()));
  assert.equal(horizon.outcome, 'ok', `The read key was not accepted: ${horizon.code}`);
  assert.equal((horizon.body as HistoryHorizon).oldestEventAt, null, 'The project of the read key already holds events. Use an empty one.');
  const { load, bulk, steady, stored } = await measure(target);
  const counts = { acknowledged: load.acknowledged.size, stored: await stored() };
  return {
    stopped: stop.reason(),
    results: { bulk, steady, counts },
    verify() {
      assert.equal(stop.reason(), undefined, `Stopped early: ${stop.reason()}`);
      assert.deepEqual(bulk.writes.notOk, {}, 'bulk: writes were not all answered');
      assert.equal(counts.stored, counts.acknowledged, 'Stored and acknowledged events differ');
      requireHealthy('steady', steady);
    },
  };
}

const EXCESS_BATCHES = 10;
const EXCESS_QUERIES = 30;
const PLAN = { id: 'capacity-fictional', monthlyEvents: 5000, monthlyQueries: 50 };
/** Printed by each API process once a second: what the process itself uses, without asking the operating system. */
const PROBE = `data:text/javascript,${encodeURIComponent(
  `setInterval(()=>console.log(JSON.stringify({event:'capacity.process',pid:process.pid,rss:process.memoryUsage().rss,cpu:process.cpuUsage()})),1000).unref()`,
)}`;
const SERVERS = 2;

function processUse(log: string) {
  const last = new Map<number, { peakRssMB: number; cpuSeconds: number }>();
  for (const line of log.split('\n')) {
    if (!line.startsWith('{"event":"capacity.process"')) continue;
    const { pid, rss, cpu } = JSON.parse(line) as { pid: number; rss: number; cpu: { user: number; system: number } };
    last.set(pid, {
      peakRssMB: Math.max(last.get(pid)?.peakRssMB ?? 0, Math.round(rss / 1e6)),
      cpuSeconds: Math.round((cpu.user + cpu.system) / 1e5) / 10,
    });
  }
  return [...last.values()];
}

async function againstScratch(stack: PilotStack) {
  const { prisma, eventUsage, monthStart, databaseClock } = await import('@logbird/database');
  const { createClickHouseClient } = await import('@logbird/clickhouse');
  const { generateApiKey } = await import('../apps/server/src/keys');
  const clickhouse = createClickHouseClient();
  const rows = async <T>(query: string, params: Record<string, unknown> = {}) =>
    (await clickhouse.query({ query, query_params: params, format: 'JSONEachRow' })).json<T>();
  async function workspace(name: string, projects: number) {
    const id = randomUUID();
    await prisma.organization.create({ data: { id, name, slug: `${run}-${name}`, createdAt: new Date() } });
    const targets: (Target & { projectId: string })[] = [];
    for (let index = 0; index < projects; index++) {
      const project = await prisma.project.create({ data: { organizationId: id, name: `${name} ${index}`, slug: `${name}-${index}` } });
      const [ingest, read] = [generateApiKey('ingest'), generateApiKey('read')];
      await prisma.apiKey.createMany({
        data: [
          { projectId: project.id, name: 'Capacity', kind: 'ingest', hash: ingest.hash, prefix: ingest.prefix },
          { projectId: project.id, name: 'Capacity', kind: 'read', hash: read.hash, prefix: read.prefix },
        ],
      });
      targets.push({ endpoints: stack.endpoints, ingestKey: ingest.secret, readKey: read.secret, projectId: project.id });
    }
    const metered = async () => eventUsage(id, monthStart(await databaseClock()));
    const stored = async () => {
      const [row] = await rows<{ n: string }>('SELECT toString(count()) AS n FROM events WHERE project_id IN {ids:Array(String)}', {
        ids: targets.map((target) => target.projectId),
      });
      return Number(row?.n);
    };
    return { id, targets, metered, stored };
  }

  /** Two projects and both API processes race for the last events and queries of one plan. */
  async function raceForPlan(limited: Awaited<ReturnType<typeof workspace>>) {
    const loads = limited.targets.map((target) => createLoad(target, stop));
    const batchSize = 250;
    const batchCount = PLAN.monthlyEvents / batchSize + EXCESS_BATCHES;
    const batches = bodies(eventSource(batchCount * batchSize), batchCount, batchSize);
    const writes = createRecorder(stop);
    await closedLoop(8, batches.length, stop, async (index) => void (await loads[index % loads.length]?.send(batches[index] as Batch, writes)));
    const queries = createRecorder(stop);
    const queryCount = PLAN.monthlyQueries + EXCESS_QUERIES;
    await closedLoop(queryCount, queryCount, stop, async (index) => {
      await loads[index % loads.length]?.read(`/v1/events?${new URLSearchParams({ ...window, limit: '1' })}`, queries);
    });
    return {
      plan: PLAN,
      writes: writes.report(),
      queries: queries.report(),
      events: {
        acknowledged: loads.reduce((sum, load) => sum + load.acknowledged.size, 0),
        stored: await limited.stored(),
        metered: await limited.metered(),
      },
      queriesAnswered: queries.count('ok'),
    };
  }

  try {
    const open = await workspace('open', 1);
    const limited = await workspace('limited', 2);
    await prisma.workspacePlan.create({ data: { organizationId: limited.id, planId: PLAN.id, updatedAt: new Date() } });
    const [openTarget] = open.targets;
    const [limitedTarget] = limited.targets;
    assert(openTarget && limitedTarget);

    const { load, bulk, steady, steadyLoad, stored } = await measure(openTarget);
    const plan = await raceForPlan(limited);

    // The workspace at its limit keeps sending full batches while the other one carries its steady load again.
    const refusals = createRecorder(stop);
    const atLimit = createLoad(limitedTarget, stop);
    const offered = { batchesPerSecond: 10, batch: 1000 };
    // One batch, sent again and again, as a producer does that is refused.
    const refused = batchBody(Array.from(eventSource(offered.batch)(offered.batch), (event) => ({ ...event, id: `${event.id}-refused` })));
    const [beside, { notSent }] = await Promise.all([
      steadyLoad(),
      openLoop(offered.batchesPerSecond, profile.seconds, stop, async (_index, dueAt) => {
        await atLimit.send(refused, refusals, dueAt);
      }),
    ]);
    const counts = { acknowledged: load.acknowledged.size, stored: await stored(), metered: await open.metered() };
    const refusedReport = refusals.report();
    const limitedAfter = { stored: await limited.stored(), metered: await limited.metered() };
    const [disk] = await rows<{ bytes: string; events: string }>(
      `SELECT toString(sum(bytes_on_disk)) AS bytes, toString(sumIf(rows, table = 'events')) AS events
       FROM system.parts WHERE database = currentDatabase() AND active`,
    );
    const [postgres] = await prisma.$queryRaw<{ bytes: number }[]>`SELECT pg_database_size(current_database())::float8 AS bytes`;
    return {
      stopped: stop.reason(),
      results: {
        bulk,
        steady,
        plan,
        besideWorkspaceAtLimit: { offered, notSent, refused: refusedReport, steady: beside },
        counts,
        footprint: {
          clickhouseBytesPerEvent: Math.round(Number(disk?.bytes) / Number(disk?.events)),
          postgresMB: Math.round((postgres?.bytes ?? 0) / 1e6),
          apiProcesses: processUse(stack.log()),
        },
      },
      verify() {
        assert.equal(stop.reason(), undefined, `Stopped early: ${stop.reason()}`);
        assert.deepEqual(bulk.writes.notOk, {}, 'bulk: writes were not all answered');
        requireRefusals('plan writes', plan.writes, EXCESS_BATCHES);
        requireRefusals('plan queries', plan.queries, EXCESS_QUERIES);
        const exact = { confirmed: PLAN.monthlyEvents, unsettled: 0 };
        assert.deepEqual(
          plan.events,
          { acknowledged: PLAN.monthlyEvents, stored: PLAN.monthlyEvents, metered: exact },
          'The event limit is not exact',
        );
        assert.equal(plan.queriesAnswered, PLAN.monthlyQueries, 'The query limit is not exact');
        assert.deepEqual(limitedAfter, { stored: PLAN.monthlyEvents, metered: exact }, 'Refused batches left something behind');
        requireRefusals('beside a workspace at its limit', refusedReport, offered.batchesPerSecond * profile.seconds, notSent);
        assert.deepEqual(
          counts,
          { acknowledged: counts.acknowledged, stored: counts.acknowledged, metered: { confirmed: counts.acknowledged, unsettled: 0 } },
          'Acknowledged, stored and metered events differ',
        );
        requireHealthy('steady', steady);
        requireHealthy('beside a workspace at its limit', beside);
      },
    };
  } finally {
    await Promise.allSettled([clickhouse.close(), prisma.$disconnect()]);
  }
}

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const conditions = {
  run,
  at: new Date().toISOString(),
  target: values.target ? new URL(values.target).host : `scratch, ${SERVERS} API processes`,
  revision: git('rev-parse', 'HEAD'),
  clean: !git('status', '--porcelain'),
  profile: { ...profile, steadyBatch: STEADY_BATCH },
  sender: { node: process.version, cpu: cpus()[0]?.model.trim(), threads: cpus().length, memoryGB: Math.round(totalmem() / 1e9) },
};

// Stop scheduling on Ctrl+C. Drain in-flight requests and disconnect both clients before dropping scratch databases.
function interrupt() {
  stop.interrupt();
  process.exitCode = 130;
}
let stack: PilotStack | undefined;
let failure: unknown;
let measured: Awaited<ReturnType<typeof againstTarget | typeof againstScratch>> | undefined;
try {
  if (values.target) measured = await againstTarget(values.target);
  else {
    process.on('SIGINT', interrupt);
    stack = await openStack({
      label: 'capacity',
      servers: SERVERS,
      env: { WORKSPACE_PLANS_ENABLED: 'true', WORKSPACE_PLANS: JSON.stringify([PLAN]) },
      nodeArgs: ['--import', PROBE],
    });
    assert(!stop.reason(), stop.reason());
    measured = await againstScratch(stack);
  }
  measured.verify();
} catch (error) {
  failure = error;
}
try {
  await stack?.close();
} catch (error) {
  failure = failure ? new AggregateError([failure, error]) : error;
}
process.off('SIGINT', interrupt);
if (process.exitCode === 130) failure ??= new Error('Interrupted');
const report = {
  passed: !failure,
  ...(failure ? { failure: (failure instanceof Error ? failure.message : String(failure)).split('\n')[0] } : {}),
  conditions,
  results: measured?.results,
};
console.log(JSON.stringify(report, null, 2));
if (values.report) {
  await mkdir(dirname(values.report), { recursive: true });
  await writeFile(values.report, `${JSON.stringify(report, null, 2)}\n`);
}
if (failure) {
  console.error(failure);
  process.exitCode ||= 1;
}
