import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  batchBody,
  bounded,
  bulkBatches,
  CAPS,
  closedLoop,
  createLoad,
  createRecorder,
  createStop,
  openLoop,
  request,
  requireRefusals,
  summarize,
} from './capacity-load.ts';

async function serving(handler, work) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await work(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('refuses a load above its caps, and anything that is not a whole number', () => {
  assert.equal(bounded('events', CAPS.events), CAPS.events);
  for (const value of [0, -1, 1.5, Number.NaN, CAPS.events + 1]) assert.throws(() => bounded('events', value), /whole number from 1 to 200000/);
});

test('reports nearest-rank percentiles, and null when nothing was measured', () => {
  const hundred = Array.from({ length: 100 }, (_, index) => 100 - index);
  assert.deepEqual(summarize(hundred), { samples: 100, p50: 50, p95: 95, p99: 99, max: 100 });
  assert.deepEqual(summarize([]), { samples: 0, p50: null, p95: null, p99: null, max: null });
});

test('stops after failures, but not after refusals by a limit', async () => {
  const stop = createStop();
  const recorder = createRecorder(stop);
  for (let index = 0; index < 50; index++) recorder.add({ outcome: 'quota', code: 'quota_exceeded' }, 1);
  assert.equal(stop.reason(), undefined);
  let sent = 0;
  await closedLoop(2, 1000, stop, async () => {
    sent++;
    recorder.add({ outcome: 'failed', code: 'http_500' }, 1);
  });
  assert.ok(sent < 10, `${sent} requests were sent to a failing server`);
  assert.match(stop.reason(), /http_500/);
  await openLoop(40, 1, stop, async () => assert.fail('a stopped run sent a request'));
});

test('times a paced request from when it was due, so a stalled server is not hidden', async () => {
  const late = [];
  await openLoop(20, 0.5, createStop(), async (index, dueAt) => {
    // The first request blocks this process, as a stall would delay every later one.
    if (index === 0) while (performance.now() - dueAt < 300);
    late.push(performance.now() - dueAt);
  });
  assert.equal(late.length, 10);
  assert.ok(late[1] > 200, `the request due during the stall was timed as ${late[1]} ms`);
});

test('does not exceed the cap of open requests and says how many it left out', async () => {
  let open = 0;
  let most = 0;
  const release = Promise.withResolvers();
  const running = openLoop(10_000, 0.01, createStop(), async () => {
    most = Math.max(most, ++open);
    await release.promise;
  });
  setTimeout(release.resolve, 100);
  assert.deepEqual(await running, { notSent: 100 - CAPS.inFlight });
  assert.equal(most, CAPS.inFlight);
});

test('tells an answer, a limit and a failure apart, and counts only acknowledged events', async () => {
  const answers = [
    [202, { accepted: 1, ids: ['a'] }],
    [429, { error: { code: 'quota_exceeded' } }],
    [429, { error: { code: 'rate_limited' } }],
    [503, { error: { code: 'ingest_pending' } }],
    [502, 'bad gateway'],
  ];
  await serving(
    (_request, response) => {
      const [status, body] = answers.shift();
      response.writeHead(status).end(typeof body === 'string' ? body : JSON.stringify(body));
    },
    async (endpoint) => {
      const stop = createStop();
      const load = createLoad({ endpoints: [endpoint], ingestKey: 'fictional', readKey: 'fictional' }, stop);
      const recorder = createRecorder(stop);
      for (let index = 0; index < 5; index++) await load.send(batchBody([{ id: 'a' }]), recorder);
      assert.deepEqual([...load.acknowledged], ['a']);
      assert.deepEqual(recorder.report().notOk, { quota_exceeded: 1, rate_limited: 1, ingest_pending: 1, http_502: 1 });
      assert.deepEqual(
        ['ok', 'quota', 'rate_limited', 'failed'].map((outcome) => recorder.count(outcome)),
        [1, 1, 1, 2],
      );
    },
  );
});

test('a 202 must acknowledge the whole submitted batch', async () => {
  const answers = [
    { accepted: 1, ids: ['a'], rejected: [{ index: 1, code: 'invalid_event' }] },
    { accepted: 2, ids: ['a', 'b'], rejected: [{ index: 1 }] },
    { accepted: 1, ids: ['a'] },
    { accepted: 2, ids: ['a', 'a'] },
    { accepted: 2, ids: ['a', 'wrong'] },
    { accepted: 2, ids: ['a', 'b'], rejected: [] },
  ];
  await serving(
    (_request, response) => response.writeHead(202).end(JSON.stringify(answers.shift())),
    async (endpoint) => {
      const stop = createStop();
      const load = createLoad({ endpoints: [endpoint], ingestKey: 'fictional', readKey: 'fictional' }, stop);
      const recorder = createRecorder(stop);
      const batch = batchBody([{ id: 'a' }, { id: 'b' }]);
      assert.equal((await load.send(batch, recorder)).outcome, 'failed');
      assert.deepEqual([...load.acknowledged], ['a']);
      for (let i = 0; i < 4; i++) assert.equal((await load.send(batch, recorder)).outcome, 'failed');
      assert.equal(recorder.report().samples, 0);
      assert.equal((await load.send(batch, recorder)).outcome, 'ok');
      assert.deepEqual([...load.acknowledged], ['a', 'b']);
    },
  );
});

test('bulk load sends exactly the requested events including partial first and last batches', () => {
  const batch = (size) => Array.from({ length: size }, (_, id) => ({ id: String(id), tenant: {}, targets: [{}] }));
  for (const [total, expected] of [
    [1, [1]],
    [1000, [1000]],
    [2001, [1000, 1000, 1]],
  ]) {
    const { history } = bulkBatches(batch, total, 1000);
    assert.deepEqual(
      history.map(({ body }) => JSON.parse(body).events.length),
      expected,
    );
  }
});

test('every excess request needs a quota refusal even if successful counts match', () => {
  const recorder = createRecorder(createStop());
  recorder.add({ outcome: 'ok', code: 'ok' }, 3);
  recorder.add({ outcome: 'quota', code: 'quota_exceeded' }, 2);
  requireRefusals('race', recorder.report(), 1);
  assert.throws(() => requireRefusals('race', recorder.report(), 2), /expected 2/);
  assert.throws(() => requireRefusals('refusals', recorder.report(), 1, 1), /not sent/);
  recorder.add({ outcome: 'failed', code: 'http_500' }, 3);
  assert.throws(() => requireRefusals('race', recorder.report(), 1), /expected 1/);
});

test('interrupt drains in-flight work and stops both schedulers', async () => {
  const stop = createStop();
  const sent = [];
  await openLoop(40, 1, stop, async (index) => {
    stop.interrupt();
    await Promise.resolve();
    sent.push(index);
  });
  await closedLoop(2, 8, stop, async () => assert.fail('sent after interrupt'));
  assert.deepEqual(sent, [0]);
});

test('never follows a redirect with a key', async () => {
  await serving(
    (_request, response) => response.writeHead(302, { Location: 'http://127.0.0.1:1/' }).end(),
    async (endpoint) => assert.equal((await request(endpoint, 'fictional')).outcome, 'failed'),
  );
});
