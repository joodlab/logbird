import assert from 'node:assert/strict';
import { Logbird } from '@logbird/sdk';

// Fictional payloads, assigned closed example port; no service data is written.
const client = new Logbird({ apiKey: 'fictional', endpoint: 'http://127.0.0.1:4875', batchSize: 1000, maxRetries: 1 });
const before = process.memoryUsage().heapUsed;
for (let i = 0; i < 50_000; i++) client.track({ action: 'validator.backpressure', metadata: { pad: 'x'.repeat(200) } });
// A failed flush keeps the events for a retry.
await assert.rejects(client.flush(), { code: 'ingest_request_failed' });
assert.equal(client.queueSize, 10_000);
assert.deepEqual(client.droppedByReason, { queue_full: 40_000 });
console.log(
  JSON.stringify({
    tracked: 50_000,
    queueLength: client.queueSize,
    dropped: client.dropped,
    heapGrowthMB: Math.round((process.memoryUsage().heapUsed - before) / 1e6),
  }),
);
// A failed shutdown is final: it rejects, and accounts for every event it could not deliver.
await assert.rejects(client.shutdown(), { code: 'ingest_request_failed' });
assert.equal(client.queueSize, 0);
assert.deepEqual(client.droppedByReason, { queue_full: 40_000, shutdown: 10_000 });
assert.equal(client.dropped, 50_000);
