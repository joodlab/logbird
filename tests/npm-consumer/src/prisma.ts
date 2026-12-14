import assert from 'node:assert/strict';
import { logbirdPrisma, withPrismaAudit } from '@logbird/prisma';
import { type EventInput, Logbird } from '@logbird/sdk';
import { createAudit } from '@logbird/sdk/integration';

type WriteHook = (params: { model: string; operation: string; args: object; query: (args: object) => Promise<unknown> }) => Promise<unknown>;

const events: EventInput[] = [];
const client = new Logbird({ endpoint: 'http://unused', apiKey: 'lb_ingest_fictional' });
client.track = (event) => {
  events.push(event);
};
const audit = await createAudit(
  { client, actor: () => ({ type: 'user', id: 'fictional-user' }), useRequestIdHeader: true },
  {},
  new Request('http://host/', { headers: { 'x-request-id': 'req_trusted' } }),
);

let hook: WriteHook | undefined;
const prismaHost = {
  invoice: { name: 'Invoice', fields: { id: {} } },
  $transaction: async () => undefined,
  $extends(extension: { query: { $allOperations: WriteHook } }) {
    hook = extension.query.$allOperations;
    return this;
  },
};
logbirdPrisma({ client, models: { Invoice: { capture: 'summary' } } })(prismaHost);
const write = hook;
assert.ok(write, 'the host installed the Prisma query hook');
await withPrismaAudit(audit, () => write({ model: 'Invoice', operation: 'create', args: {}, query: async () => ({ id: 'inv_11' }) }), {
  parentEventId: 'evt_parent',
});
await audit.pending();
await client.shutdown();

assert.equal(events.length, 1);
const event = events[0];
assert.ok(event);
assert.equal(event.action, 'invoice.created');
assert.deepEqual(event.targets, [{ type: 'Invoice', id: 'inv_11' }]);
assert.equal(event.actor?.id, 'fictional-user');
assert.equal(event.context?.requestId, 'req_trusted');
assert.equal(event.context?.parentEventId, 'evt_parent');
assert.equal(event.metadata?.transaction, 'uncommitted-unknown');
console.log('ok: Prisma extension captures the write target, audit scope and unknown-transaction marker');
