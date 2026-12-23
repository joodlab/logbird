// The TypeScript outbox as a process of its own, for TypeScriptOutboxTests in ../Logbird.EntityFrameworkCore.Tests. Each
// input line is one JSON command, and each output line its JSON answer. The settings come from the environment, so no
// credential is in the process list. LOGBIRD_IT_TS_OUTBOX is the root of a checkout that has packages/integrations/outbox.
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

interface Command {
  /** `ddl`, `transaction`, or a method of the outbox. */
  call: string;
  args: unknown[];
}

const { root, table, endpoint, ...connection } = JSON.parse(process.env.LOGBIRD_OUTBOX_WORKER ?? '{}');
const { createOutbox, outboxSchemaSql } = await import(pathToFileURL(resolve(root, 'packages/integrations/outbox/src/index.ts')).href);
const db = new pg.Pool({ ...connection, max: 4 });
const outbox = createOutbox({ db, table, endpoint, apiKey: 'lb_ingest_fictional', name: 'shared', batchSize: 7, requestTimeoutMs: 20_000 });

async function transaction(events: unknown[]) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const ids = await outbox.enqueue(client, ...events);
    await client.query('COMMIT');
    return ids;
  } finally {
    client.release();
  }
}

async function run({ call, args }: Command) {
  if (call === 'ddl') return outboxSchemaSql(...args);
  if (call === 'transaction') return transaction(args);
  return outbox[call](...args);
}

for await (const line of createInterface({ input: process.stdin })) {
  const answer = await run(JSON.parse(line)).then(
    (value) => ({ value }),
    (error) => ({ error: String(error.code ?? error) }),
  );
  console.log(JSON.stringify(answer));
}
await db.end();
