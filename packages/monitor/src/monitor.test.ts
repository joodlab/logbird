import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkCanary, checkReadiness, checkWorker, runChecks } from './checks.ts';
import { type Config, ConfigError, parseConfig, redactor, REMIND_AFTER_SECONDS } from './config.ts';
import type { AlertPayload } from './notify.ts';
import { EXIT, runOnce } from './run.ts';
import { acquireLock, advance, type CheckState, type State } from './state.ts';
import { parseNotices, type PublicStatus, publicStatus, renderHtml } from './status.ts';

const INGEST_KEY = 'lb_ingest_fictional';
const READ_KEY = 'lb_read_fictional';

interface Seen {
  method: string;
  path: string;
  authorization: string | undefined;
  body: string;
}
const servers: Server[] = [];
async function listen(handler: (request: Seen, response: ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const entry = {
        method: request.method ?? '',
        path: request.url ?? '',
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString(),
      };
      seen.push(entry);
      handler(entry, response);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
const send = (response: ServerResponse, status: number, body: unknown = {}) => {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
};

/** A stand-in for the deployment. Each test changes the fields it needs. */
function deployment() {
  const behaviour = {
    dependencies: { postgres: true, clickhouse: true, redis: true },
    /** `undefined` is a server that does not know `?require=worker`. */
    worker: 'ok' as string | undefined,
    ingestStatus: 202,
    acceptIds: true,
    /** 404 answers before an accepted event becomes readable; Infinity is never. */
    pollsBeforeReadable: 0,
    readStatus: 200,
    returnOtherId: false,
    /** Puts the request's Authorization header in an error body, as a careless proxy might. */
    echoSecrets: false,
    hang: false,
    override: null as ((request: Seen, response: ServerResponse) => boolean) | null,
  };
  const stored = new Map<string, number>();
  const handler = (request: Seen, response: ServerResponse) => {
    if (behaviour.hang || behaviour.override?.(request, response)) return;
    const url = new URL(request.path, 'http://stub');
    if (url.pathname === '/readyz') {
      const up = Object.values(behaviour.dependencies).every(Boolean);
      const required = url.searchParams.get('require') === 'worker' && behaviour.worker !== undefined;
      const ready = up && (!required || behaviour.worker === 'ok');
      return send(response, ready ? 200 : 503, {
        status: ready ? 'ok' : 'degraded',
        checks: behaviour.dependencies,
        ...(required ? { worker: up ? behaviour.worker : 'unknown' } : {}),
      });
    }
    const echoed = behaviour.echoSecrets ? { error: `rejected ${request.authorization}` } : {};
    if (request.method === 'POST' && url.pathname === '/v1/events') {
      if (behaviour.ingestStatus !== 202) return send(response, behaviour.ingestStatus, echoed);
      const { id } = JSON.parse(request.body) as { id: string };
      stored.set(id, 0);
      return send(response, 202, { accepted: behaviour.acceptIds ? 1 : 0, ids: behaviour.acceptIds ? [id] : [], rejected: [] });
    }
    const id = url.pathname.match(/^\/v1\/events\/(.+)$/)?.[1];
    if (request.method === 'GET' && id) {
      if (behaviour.readStatus !== 200) return send(response, behaviour.readStatus, echoed);
      const polls = stored.get(id);
      if (polls === undefined || polls < behaviour.pollsBeforeReadable) {
        if (polls !== undefined) stored.set(id, polls + 1);
        return send(response, 404, echoed);
      }
      return send(response, 200, { event: { id: behaviour.returnOtherId ? 'another-event' : id } });
    }
    return send(response, 404);
  };
  return { behaviour, start: () => listen(handler) };
}

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'logbird-monitor-'));
});
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
  rmSync(directory, { recursive: true, force: true });
});

const CANARY_ENV = { MONITOR_CANARY_INGEST_KEY: INGEST_KEY, MONITOR_CANARY_READ_KEY: READ_KEY };
function configure(baseUrl: string, env: Record<string, string> = {}, args: string[] = []): Config {
  const config = parseConfig(['--base-url', baseUrl, '--state', join(directory, 'state.json'), '--timeout-ms', '3000', ...args], env);
  // Generous limits, so a slow machine does not fail a test. The tests that wait for a limit shorten it.
  return { ...config, readbackSeconds: 3 };
}

/** Runs the monitor with a clock the test moves, collecting every printed line. */
function harness(config: Config) {
  const lines: string[] = [];
  let clock = Date.parse('2027-01-02T10:00:00.000Z');
  return {
    lines,
    events: (name: string) => lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((entry) => entry.event === name),
    /** Advances the clock by `seconds`, then runs once. */
    run: (seconds = 30, override: Partial<Config> = {}) => {
      clock += seconds * 1000;
      return runOnce({ ...config, ...override }, { fetch, now: () => new Date(clock), print: (line) => lines.push(line), pollMs: 20 });
    },
    state: () => JSON.parse(readFileSync(config.statePath, 'utf8')) as State,
    status: () => JSON.parse(readFileSync(join(config.statusDir ?? '', 'status.json'), 'utf8')) as PublicStatus,
  };
}

describe('configuration', () => {
  const parse = (args: string[], env: Record<string, string> = {}) => parseConfig(args, env);

  it('takes keys from the environment or a file and never from an argument', () => {
    const file = join(directory, 'ingest-key');
    writeFileSync(file, `${INGEST_KEY}\n`);
    const config = parse(['--base-url', 'https://logbird.example'], { MONITOR_CANARY_INGEST_KEY_FILE: file, MONITOR_CANARY_READ_KEY: READ_KEY });
    expect(config.canary).toEqual({ ingestKey: INGEST_KEY, readKey: READ_KEY });
    expect(() => parse(['--base-url', 'https://logbird.example', '--ingest-key', INGEST_KEY])).toThrow(ConfigError);
    // The refusal names the option and not the value given to it.
    expect(() => parse(['--base-url', 'https://logbird.example', `--ingest-key=${INGEST_KEY}`])).not.toThrow(INGEST_KEY);
  });

  it('refuses a canary with one key, a key given twice and an unreadable key file', () => {
    const base = ['--base-url', 'https://logbird.example'];
    expect(() => parse(base, { MONITOR_CANARY_INGEST_KEY: INGEST_KEY })).toThrow(/needs both/);
    expect(() => parse(base, { ...CANARY_ENV, MONITOR_CANARY_READ_KEY_FILE: 'x' })).toThrow(/not both/);
    expect(() => parse(base, { MONITOR_CANARY_INGEST_KEY_FILE: join(directory, 'missing'), MONITOR_CANARY_READ_KEY: READ_KEY })).toThrow(
      /cannot be read/,
    );
  });

  it('sends secrets only over https or to this machine', () => {
    expect(() => parse([])).toThrow(/--base-url/);
    expect(() => parse(['--base-url', 'http://logbird.example'])).toThrow(/https/);
    expect(() => parse(['--base-url', 'https://user:pass@logbird.example'])).toThrow(/user name/);
    expect(() => parse(['--base-url', 'https://logbird.example/console'])).toThrow(/origin/);
    expect(() => parse(['--base-url', 'https://logbird.example'], { MONITOR_ALERT_WEBHOOK_URLS: 'https://a.example/x,http://b.example/y' })).toThrow(
      /Alert receiver 2/,
    );
    expect(() => parse(['--base-url', 'https://logbird.example'], { MONITOR_HEARTBEAT_URL: 'ftp://c.example' })).toThrow(/heartbeat/);
    expect(parse(['--base-url', 'http://localhost:4601']).baseUrl.href).toBe('http://localhost:4601/');
    expect(() => parse(['--base-url', 'https://logbird.example', '--interval', '5'])).toThrow(/at least 10/);
  });

  it('replaces every configured secret in a text', () => {
    const redact = redactor({
      canary: { ingestKey: INGEST_KEY, readKey: READ_KEY },
      webhooks: ['https://hooks.example/T0KEN'],
      heartbeatUrl: 'https://beat.example/T0KEN/long',
    });
    expect(redact(`a ${INGEST_KEY} b ${READ_KEY} c https://hooks.example/T0KEN d https://beat.example/T0KEN/long`)).toBe(
      'a [redacted] b [redacted] c [redacted] d [redacted]',
    );
  });
});

describe('readiness and worker checks', () => {
  it('passes against a ready deployment with a working worker', async () => {
    const stub = deployment();
    const config = configure((await stub.start()).url);
    expect(await checkReadiness(fetch, config)).toMatchObject({ outcome: 'ok', reason: 'ok' });
    expect(await checkWorker(fetch, config)).toMatchObject({ outcome: 'ok', reason: 'ok' });
  });

  it('names the dependency that is down and does not ask about the worker', async () => {
    const stub = deployment();
    stub.behaviour.dependencies = { postgres: true, clickhouse: false, redis: false };
    const { url, seen } = await stub.start();
    const results = await runChecks(fetch, configure(url));
    expect(results).toMatchObject([
      { check: 'readiness', outcome: 'fail', reason: 'dependency_down:clickhouse,redis' },
      { check: 'worker', outcome: 'unknown', reason: 'blocked_by_readiness' },
    ]);
    expect(seen.map((request) => request.path)).toEqual(['/readyz']);
  });

  it('fails when the worker stopped while every store answers', async () => {
    const stub = deployment();
    stub.behaviour.worker = 'late';
    const results = await runChecks(fetch, configure((await stub.start()).url));
    expect(results).toMatchObject([
      { check: 'readiness', outcome: 'ok' },
      { check: 'worker', outcome: 'fail', reason: 'worker_late' },
    ]);
    stub.behaviour.worker = 'unknown';
    expect(await checkWorker(fetch, configure((await stub.start()).url))).toMatchObject({ outcome: 'fail', reason: 'worker_unknown' });
  });

  it('does not take a 200 that says nothing about the worker for a working worker', async () => {
    const stub = deployment();
    stub.behaviour.worker = undefined;
    expect(await checkWorker(fetch, configure((await stub.start()).url))).toMatchObject({ outcome: 'fail', reason: 'invalid_response' });
  });

  it.each([
    [
      'a 200 that is not the readiness answer',
      (_: Seen, response: ServerResponse) => send(response, 200, { status: 'degraded' }),
      'invalid_response',
    ],
    ['a 200 that is not JSON', (_: Seen, response: ServerResponse) => response.end('<html>ok</html>'), 'invalid_response'],
    ['a 502 from a proxy', (_: Seen, response: ServerResponse) => response.writeHead(502).end('Bad gateway'), 'http_502'],
    [
      'a redirect',
      (_: Seen, response: ServerResponse) => response.writeHead(302, { Location: 'https://elsewhere.example/readyz' }).end(),
      'redirected',
    ],
    [
      'a body past the size limit',
      (_: Seen, response: ServerResponse) => response.end(JSON.stringify({ status: 'ok', pad: 'x'.repeat(70_000) })),
      'invalid_response',
    ],
  ])('fails on %s', async (_name, respond, reason) => {
    const stub = deployment();
    stub.behaviour.override = (request, response) => {
      respond(request, response);
      return true;
    };
    expect(await checkReadiness(fetch, configure((await stub.start()).url))).toMatchObject({ outcome: 'fail', reason });
  });

  it('fails on a deployment that does not answer in time, and on one that is not there', async () => {
    const stub = deployment();
    stub.behaviour.hang = true;
    const { url } = await stub.start();
    expect(await checkReadiness(fetch, configure(url, {}, ['--timeout-ms', '200']))).toMatchObject({ outcome: 'fail', reason: 'timeout' });
    await new Promise((resolve) => {
      servers[0]?.closeAllConnections();
      servers[0]?.close(resolve);
    });
    expect(await checkReadiness(fetch, configure(url))).toMatchObject({ outcome: 'fail', reason: 'unreachable' });
  });
});

describe('canary', () => {
  it('sends one fictional event with its own keys and reads that id back', async () => {
    const stub = deployment();
    stub.behaviour.pollsBeforeReadable = 2;
    const { url, seen } = await stub.start();
    expect(await checkCanary(fetch, configure(url, CANARY_ENV), 20)).toMatchObject([
      { check: 'ingest', outcome: 'ok' },
      { check: 'read', outcome: 'ok' },
    ]);
    const [write, ...reads] = seen;
    const sent = JSON.parse(write?.body ?? '{}') as Record<string, string>;
    expect(sent).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), action: 'monitor.canary', source: 'logbird-monitor' });
    expect(write?.authorization).toBe(`Bearer ${INGEST_KEY}`);
    expect(reads).toHaveLength(3);
    expect(reads.every((read) => read.path === `/v1/events/${sent.id}` && read.authorization === `Bearer ${READ_KEY}`)).toBe(true);
  });

  it('does not run without keys', async () => {
    const { url, seen } = await deployment().start();
    expect(await checkCanary(fetch, configure(url))).toEqual([]);
    expect(seen).toEqual([]);
  });

  it('fails an accepted event that cannot be read in time', async () => {
    const stub = deployment();
    stub.behaviour.pollsBeforeReadable = Number.POSITIVE_INFINITY;
    const config = { ...configure((await stub.start()).url, CANARY_ENV), readbackSeconds: 0.3 };
    expect(await checkCanary(fetch, config, 300)).toMatchObject([
      { check: 'ingest', outcome: 'ok' },
      { check: 'read', outcome: 'fail', reason: 'not_readable_in_time' },
    ]);
  });

  it('reports the read as not evaluated, never as passed, when the event was not accepted', async () => {
    const stub = deployment();
    stub.behaviour.ingestStatus = 401;
    const { url, seen } = await stub.start();
    expect(await checkCanary(fetch, configure(url, CANARY_ENV), 20)).toMatchObject([
      { check: 'ingest', outcome: 'fail', reason: 'http_401' },
      { check: 'read', outcome: 'unknown', reason: 'blocked_by_ingest' },
    ]);
    expect(seen).toHaveLength(1);
    stub.behaviour.ingestStatus = 202;
    stub.behaviour.acceptIds = false;
    expect((await checkCanary(fetch, configure(url, CANARY_ENV), 20))[0]).toMatchObject({ outcome: 'fail', reason: 'not_accepted' });
  });

  it('fails a refused read key at once, a failing read after the time limit, and an answer for another event', async () => {
    const stub = deployment();
    const { url, seen } = await stub.start();
    const config = configure(url, CANARY_ENV);
    stub.behaviour.readStatus = 403;
    expect((await checkCanary(fetch, config, 20))[1]).toMatchObject({ outcome: 'fail', reason: 'http_403' });
    expect(seen).toHaveLength(2);
    stub.behaviour.readStatus = 500;
    expect((await checkCanary(fetch, { ...config, readbackSeconds: 0.3 }, 300))[1]).toMatchObject({ outcome: 'fail', reason: 'http_500' });
    stub.behaviour.readStatus = 200;
    stub.behaviour.returnOtherId = true;
    expect((await checkCanary(fetch, config, 20))[1]).toMatchObject({ outcome: 'fail', reason: 'invalid_response' });
  });
});

describe('alert rules', () => {
  const at = (minutes: number) => new Date(Date.parse('2027-01-02T10:00:00.000Z') + minutes * 60_000).toISOString();
  const result = (outcome: 'ok' | 'fail' | 'unknown', check: 'readiness' | 'read' = 'readiness') => ({
    check,
    outcome,
    reason: outcome === 'fail' ? 'http_503' : outcome,
    ms: 1,
  });
  /** Applies outcomes one minute apart and returns the alert kinds in order. */
  function sequence(outcomes: ('ok' | 'fail' | 'unknown')[], check: 'readiness' | 'read' = 'readiness') {
    let state: CheckState | undefined;
    const kinds: (string | null)[] = [];
    outcomes.forEach((outcome, minute) => {
      const next = advance(state, result(outcome, check), at(minute));
      state = next.state;
      kinds.push(next.notification?.kind ?? null);
    });
    return { kinds, state: state as CheckState };
  }

  it('alerts once on the third consecutive readiness failure, and on the second canary failure', () => {
    expect(sequence(['fail', 'fail', 'fail', 'fail']).kinds).toEqual([null, null, 'fired', null]);
    expect(sequence(['fail', 'fail', 'ok', 'fail', 'fail']).kinds).toEqual([null, null, null, null, null]);
    expect(sequence(['fail', 'fail'], 'read').kinds).toEqual([null, 'fired']);
  });

  it('dates the alert from the first failure', () => {
    let state: CheckState | undefined;
    let fired = null;
    for (const minute of [0, 1, 2]) ({ state, notification: fired } = advance(state, result('fail'), at(minute)));
    expect(fired).toMatchObject({ kind: 'fired', since: at(0), at: at(2), consecutiveFailures: 3, reason: 'http_503' });
  });

  it('resolves only after two consecutive passes', () => {
    expect(sequence(['fail', 'fail', 'fail', 'ok', 'fail', 'ok', 'ok', 'ok']).kinds).toEqual([
      null,
      null,
      'fired',
      null,
      null,
      null,
      'resolved',
      null,
    ]);
  });

  it('neither opens nor resolves an alert on a run that could not be evaluated', () => {
    expect(sequence(['fail', 'fail', 'unknown', 'unknown']).kinds).toEqual([null, null, null, null]);
    const open = sequence(['fail', 'fail', 'fail', 'unknown', 'unknown', 'unknown']);
    expect(open.kinds.slice(3)).toEqual([null, null, null]);
    expect(open.state.firingSince).toBe(at(0));
    // One pass, then unknown, then another pass: two passes with no failure between them.
    expect(sequence(['fail', 'fail', 'fail', 'ok', 'unknown', 'ok']).kinds.at(-1)).toBe('resolved');
  });

  it('repeats an open alert every 30 minutes, also while it cannot be evaluated', () => {
    let state: CheckState | undefined;
    for (const minute of [0, 1, 2]) ({ state } = advance(state, result('fail'), at(minute)));
    const minutes = REMIND_AFTER_SECONDS / 60;
    expect(advance(state, result('fail'), at(2 + minutes - 1)).notification).toBeNull();
    const reminder = advance(state, result('unknown'), at(2 + minutes));
    expect(reminder.notification).toMatchObject({ kind: 'reminder', since: at(0) });
    expect(advance(reminder.state, result('fail'), at(3 + minutes)).notification).toBeNull();
  });
});

describe('a run', () => {
  /** A receiver that records what it is sent; `status` decides whether it accepts. */
  async function receiver(status = { code: 200 }) {
    const accepted: AlertPayload[] = [];
    const { url, seen } = await listen((request, response) => {
      if (status.code === 200 && request.method === 'POST') accepted.push(JSON.parse(request.body) as AlertPayload);
      send(response, status.code);
    });
    /** `payloads` are the alerts it accepted; `seen` is every request, refused ones too. */
    return { url: `${url}/hook/RECEIVER-T0KEN`, status, payloads: () => accepted, seen };
  }

  it('alerts when the worker stops with healthy stores, and again when it recovers', async () => {
    const stub = deployment();
    const sink = await receiver();
    const beat = await receiver();
    const config = configure((await stub.start()).url, { MONITOR_ALERT_WEBHOOK_URLS: sink.url, MONITOR_HEARTBEAT_URL: beat.url }, [
      '--status-dir',
      join(directory, 'public'),
    ]);
    const monitor = harness(config);

    expect(await monitor.run()).toBe(EXIT.ok);
    expect(monitor.status().overall).toBe('operational');
    stub.behaviour.worker = 'late';
    expect(await monitor.run()).toBe(EXIT.failed);
    expect(sink.payloads()).toEqual([]);
    expect(monitor.status().components.find((component) => component.id === 'background')?.state).toBe('operational');

    expect(await monitor.run()).toBe(EXIT.failed);
    expect(sink.payloads()).toEqual([
      {
        source: 'logbird-monitor',
        environment: 'production',
        id: expect.any(String),
        dedupKey: 'logbird/production/worker',
        kind: 'fired',
        check: 'worker',
        priority: 'P1',
        title: 'The Logbird worker is late',
        reason: 'worker_late',
        since: '2027-01-02T10:01:00.000Z',
        at: '2027-01-02T10:01:30.000Z',
        consecutiveFailures: 2,
        runbook: 'docs/worker-progress.md#when-it-is-late',
      },
    ]);
    expect(monitor.status()).toMatchObject({
      overall: 'disrupted',
      components: expect.arrayContaining([
        { id: 'background', name: 'Background processing and retention', state: 'disrupted', since: '2027-01-02T10:01:00.000Z' },
      ]),
    });
    expect(monitor.status().components.find((component) => component.id === 'api')?.state).toBe('operational');

    stub.behaviour.worker = 'ok';
    expect(await monitor.run()).toBe(EXIT.ok);
    expect(monitor.status().overall).toBe('disrupted');
    expect(await monitor.run()).toBe(EXIT.ok);
    expect(sink.payloads().map((payload) => [payload.kind, payload.title, payload.since])).toEqual([
      ['fired', 'The Logbird worker is late', '2027-01-02T10:01:00.000Z'],
      ['resolved', 'Resolved: The Logbird worker is late', '2027-01-02T10:01:00.000Z'],
    ]);
    expect(monitor.status().overall).toBe('operational');
    expect(beat.seen).toHaveLength(5);
    expect(monitor.events('run').at(-1)).toMatchObject({ status: 'ok', openAlerts: [], notMonitored: ['ingest', 'read'], exitCode: 0 });
  });

  it('sends one alert for an outage, not one for each check behind it', async () => {
    const stub = deployment();
    const sink = await receiver();
    const monitor = harness(
      configure((await stub.start()).url, { MONITOR_ALERT_WEBHOOK_URLS: sink.url }, ['--status-dir', join(directory, 'public')]),
    );
    await monitor.run();
    stub.behaviour.dependencies.postgres = false;
    for (let run = 0; run < 5; run++) expect(await monitor.run()).toBe(EXIT.failed);
    expect(sink.payloads().map((payload) => [payload.check, payload.kind, payload.reason])).toEqual([
      ['readiness', 'fired', 'dependency_down:postgres'],
    ]);
    // The worker was working when last seen, but nobody can say so now.
    expect(monitor.status().components.map((component) => [component.id, component.state])).toEqual([
      ['api', 'disrupted'],
      ['ingestion', 'not_monitored'],
      ['search', 'not_monitored'],
      ['background', 'unknown'],
      ['email', 'not_monitored'],
    ]);
  });

  it('keeps an alert no receiver accepted, withholds the heartbeat, and delivers it once a receiver is back', async () => {
    const stub = deployment();
    stub.behaviour.worker = 'late';
    const primary = await receiver({ code: 500 });
    const backup = await receiver({ code: 503 });
    const beat = await receiver();
    const monitor = harness(
      configure((await stub.start()).url, { MONITOR_ALERT_WEBHOOK_URLS: `${primary.url},${backup.url}`, MONITOR_HEARTBEAT_URL: beat.url }),
    );

    expect(await monitor.run()).toBe(EXIT.failed);
    expect(beat.seen).toHaveLength(1);
    expect(await monitor.run()).toBe(EXIT.undelivered);
    expect(monitor.state().outbox).toMatchObject([{ kind: 'fired', check: 'worker' }]);
    expect(monitor.events('alert.delivery_failed')).toEqual([
      { event: 'alert.delivery_failed', id: expect.any(String), receiver: 1 },
      { event: 'alert.delivery_failed', id: expect.any(String), receiver: 2 },
    ]);
    expect(beat.seen).toHaveLength(1);
    expect(monitor.events('run').at(-1)).toMatchObject({ undeliveredAlerts: 1, exitCode: EXIT.undelivered });

    // The backup comes back: the alert is delivered there, once, and the primary's refusal is still reported.
    backup.status.code = 200;
    expect(await monitor.run()).toBe(EXIT.failed);
    expect(backup.payloads().filter((payload) => payload.kind === 'fired')).toHaveLength(1);
    expect(monitor.state().outbox).toEqual([]);
    expect(monitor.events('alert.delivery_failed').at(-1)).toMatchObject({ receiver: 1 });
    expect(beat.seen).toHaveLength(2);
    await monitor.run();
    expect(backup.payloads()).toHaveLength(1);
  });

  it('reports a heartbeat that was not accepted', async () => {
    const beat = await receiver({ code: 500 });
    const monitor = harness(configure((await deployment().start()).url, { MONITOR_HEARTBEAT_URL: beat.url }));
    expect(await monitor.run()).toBe(EXIT.undelivered);
    expect(monitor.events('heartbeat.failed')).toHaveLength(1);
  });

  it('prints alerts and sends nothing when no receiver is configured', async () => {
    const stub = deployment();
    stub.behaviour.worker = 'late';
    const monitor = harness(configure((await stub.start()).url));
    await monitor.run();
    expect(await monitor.run()).toBe(EXIT.failed);
    expect(monitor.events('alert.fired')).toMatchObject([{ check: 'worker', kind: 'fired', priority: 'P1' }]);
    expect(monitor.state().outbox).toEqual([]);
  });

  it('keeps keys, receiver addresses and event ids out of every output', async () => {
    const stub = deployment();
    stub.behaviour.echoSecrets = true;
    stub.behaviour.pollsBeforeReadable = Number.POSITIVE_INFINITY;
    const sink = await receiver();
    const beat = await receiver();
    const { url, seen } = await stub.start();
    const config = configure(url, { ...CANARY_ENV, MONITOR_ALERT_WEBHOOK_URLS: sink.url, MONITOR_HEARTBEAT_URL: beat.url }, [
      '--status-dir',
      join(directory, 'public'),
    ]);
    const monitor = harness(config);
    await monitor.run(30, { readbackSeconds: 0.3 });
    stub.behaviour.ingestStatus = 401;
    await monitor.run();
    stub.behaviour.ingestStatus = 202;
    stub.behaviour.readStatus = 403;
    await monitor.run();
    await monitor.run();
    expect(sink.payloads().map((payload) => payload.check)).toEqual(['read']);

    const eventIds = seen.filter((request) => request.method === 'POST').map((request) => (JSON.parse(request.body) as { id: string }).id);
    expect(eventIds).toHaveLength(4);
    const outputs = [
      ...monitor.lines,
      readFileSync(config.statePath, 'utf8'),
      readFileSync(join(directory, 'public', 'status.json'), 'utf8'),
      readFileSync(join(directory, 'public', 'index.html'), 'utf8'),
      ...sink.seen.map((request) => request.body),
    ].join('\n');
    for (const secret of [INGEST_KEY, READ_KEY, 'RECEIVER-T0KEN', 'Bearer', ...eventIds]) expect(outputs).not.toContain(secret);
    // The public files say nothing about the deployment's address either.
    expect(
      readFileSync(join(directory, 'public', 'status.json'), 'utf8') + readFileSync(join(directory, 'public', 'index.html'), 'utf8'),
    ).not.toContain(new URL(url).host);
  });

  it('a dry run reads only: no canary event, alert, heartbeat or file', async () => {
    const stub = deployment();
    stub.behaviour.worker = 'late';
    const sink = await receiver();
    const { url, seen } = await stub.start();
    const config = configure(url, { ...CANARY_ENV, MONITOR_ALERT_WEBHOOK_URLS: sink.url, MONITOR_HEARTBEAT_URL: sink.url }, [
      '--dry-run',
      '--status-dir',
      join(directory, 'public'),
    ]);
    const monitor = harness(config);
    expect(await monitor.run()).toBe(EXIT.failed);
    expect(await monitor.run()).toBe(EXIT.failed);
    expect(seen.map((request) => `${request.method} ${request.path}`)).toEqual([
      'GET /readyz',
      'GET /readyz?require=worker',
      'GET /readyz',
      'GET /readyz?require=worker',
    ]);
    expect(sink.seen).toEqual([]);
    expect(readdirSync(directory)).toEqual([]);
    expect(monitor.events('status.dry_run')[0]).toMatchObject({ overall: 'unknown' });
    // The keys are configured, but a dry run sent no canary: it must not read as monitored.
    expect(monitor.events('run')[0]).toMatchObject({ notMonitored: ['ingest', 'read'] });
  });

  it.each(['{"version":1,"checks":', '{"version":1,"checks":{"readiness":{}},"outbox":[]}', '{"version":1,"checks":{},"outbox":[null]}'])(
    'preserves an invalid state file and restarts checks (case %#)',
    async (contents) => {
      const config = configure((await deployment().start()).url);
      writeFileSync(config.statePath, contents);
      const monitor = harness(config);
      expect(await monitor.run()).toBe(EXIT.ok);
      expect(monitor.events('state.reset')).toHaveLength(1);
      expect(readdirSync(directory).filter((name) => name.startsWith('state.json.corrupt-'))).toHaveLength(1);
      expect(monitor.state().checks.readiness).toMatchObject({ successes: 1 });
    },
  );

  it('does not run beside another run on the same state, and takes over a lock left by a dead one', async () => {
    const { url, seen } = await deployment().start();
    const config = configure(url);
    const release = acquireLock(config.statePath);
    const monitor = harness(config);
    expect(await monitor.run()).toBe(EXIT.problem);
    expect(seen).toEqual([]);
    expect(acquireLock(config.statePath)).toBeNull();
    const old = new Date(Date.now() - 6 * 60_000);
    utimesSync(`${config.statePath}.lock`, old, old);
    expect(await monitor.run()).toBe(EXIT.ok);
    expect(existsSync(`${config.statePath}.lock`)).toBe(false);
    release?.();
  });
});

describe('public status', () => {
  const state = (checks: State['checks']): State => ({ version: 1, checks, outbox: [] });
  const passed: CheckState = {
    failures: 0,
    successes: 4,
    failingSince: null,
    firingSince: null,
    notifiedAt: null,
    lastOkAt: '2027-01-02T10:00:00.000Z',
    last: { outcome: 'ok', reason: 'ok', at: '2027-01-02T10:00:00.000Z' },
  };
  const all = ['readiness', 'worker', 'ingest', 'read'] as const;
  const build = (checks: State['checks'], notices = parseNotices('[]')) =>
    publicStatus(state(checks), [...all], notices, '2027-01-02T10:00:30.000Z', 300);

  it('does not call a component operational before a check has passed', () => {
    const status = build({
      readiness: passed,
      worker: { ...passed, lastOkAt: null, failures: 1, last: { outcome: 'fail', reason: 'worker_late', at: '2027-01-02T10:00:00.000Z' } },
    });
    expect(status.overall).toBe('unknown');
    expect(status.components.map((component) => component.state)).toEqual(['operational', 'unknown', 'unknown', 'unknown', 'not_monitored']);
    expect(build({ readiness: passed, worker: passed, ingest: passed, read: passed }).overall).toBe('operational');
  });

  it('renders a self-contained page and escapes what an operator wrote', () => {
    const notices = parseNotices(
      JSON.stringify([
        {
          title: 'Search is slow <script>alert(1)</script>',
          updates: [
            { at: '2027-01-02T09:00:00Z', state: 'investigating', message: 'We are looking into slow searches.' },
            { at: '2027-01-02T09:40:00Z', state: 'resolved', message: 'Searches answer normally again & no events were lost.' },
          ],
        },
      ]),
    );
    const html = renderHtml(
      build({ readiness: { ...passed, firingSince: '2027-01-02T09:58:00.000Z' }, worker: passed, ingest: passed, read: passed }, notices),
    );
    expect(html).toContain('Some components are disrupted');
    expect(html).toContain(
      '<span>Console and API</span><span class="state disrupted">Disrupted <span class="muted">since 2027-01-02 09:58 UTC</span></span>',
    );
    expect(html).toContain('Search is slow &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('again &amp; no events were lost.');
    expect(html.indexOf('Resolved')).toBeLessThan(html.indexOf('Investigating'));
    expect(html).not.toMatch(/(src|href)=/);
    expect(html).toContain('Last checked <time id="checked" datetime="2027-01-02T10:00:30.000Z">2027-01-02 10:00 UTC</time>');
  });

  it.each([
    ['{}', /list/],
    ['[{"title":"","updates":[]}]', /title/],
    ['[{"title":"x","updates":[]}]', /updates/],
    ['[{"title":"x","updates":[{"at":"2027-01-02 10:00","state":"resolved","message":"m"}]}]', /UTC time/],
    ['[{"title":"x","updates":[{"at":"2027-01-02T10:00:00+03:00","state":"resolved","message":"m"}]}]', /UTC time/],
    ['[{"title":"x","updates":[{"at":"2027-01-02T10:00:00Z","state":"fixed","message":"m"}]}]', /state/],
    ['[{"title":"x","updates":[{"at":"2027-01-02T10:00:00Z","state":"resolved","message":7}]}]', /message/],
    ['[null]', /title/],
  ])('refuses the notices %s', (text, message) => {
    expect(() => parseNotices(text)).toThrow(message);
  });

  it('keeps the published notices when the notices file becomes unusable', async () => {
    const notices = join(directory, 'notices.json');
    const written = [{ title: 'Delayed webhooks', updates: [{ at: '2027-01-02T09:00:00Z', state: 'identified', message: 'Webhooks are delayed.' }] }];
    writeFileSync(notices, JSON.stringify(written));
    const monitor = harness(configure((await deployment().start()).url, {}, ['--status-dir', join(directory, 'public'), '--notices', notices]));
    expect(await monitor.run()).toBe(EXIT.ok);
    expect(monitor.status().notices).toEqual(written);

    writeFileSync(notices, '[{"title": "Delayed webhooks", "updates": [');
    expect(await monitor.run()).toBe(EXIT.problem);
    expect(monitor.events('notices.invalid')).toEqual([{ event: 'notices.invalid', reason: 'Notices file: not valid JSON.' }]);
    expect(monitor.status().notices).toEqual(written);
    expect(readFileSync(join(directory, 'public', 'index.html'), 'utf8')).toContain('Webhooks are delayed.');
    expect(monitor.status().generatedAt).toBe('2027-01-02T10:01:00.000Z');
  });
});
