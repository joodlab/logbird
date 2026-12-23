// Runs the TypeScript outbox for test_typescript_outbox.py: one JSON request per input line, one JSON answer per line.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const { OUTBOX_PACKAGE, OUTBOX_DATABASE, OUTBOX_ENDPOINT, OUTBOX_KEY, OUTBOX_READ_KEY } = process.env;
const { createOutbox, outboxSchemaSql } = await import(pathToFileURL(resolve(OUTBOX_PACKAGE, 'src/index.ts')).href);
const { Pool } = createRequire(resolve(OUTBOX_PACKAGE, 'package.json'))('pg');

const db = new Pool({ connectionString: OUTBOX_DATABASE, max: 2 });
const outbox = createOutbox({ db, endpoint: OUTBOX_ENDPOINT, apiKey: OUTBOX_KEY, batchSize: 10 });

const commands = {
  schema: async (table) => outboxSchemaSql(table),
  async enqueue(event, end) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const [id] = await outbox.enqueue(client, event);
      await client.query(end);
      return id;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },
  drain: () => outbox.drain(),
  get: (id) => outbox.get(id),
  health: () => outbox.health(),
  requeue: (id) => outbox.requeue([id]),
  correct: (id, event) => outbox.correct(id, event),
  reconcile: () => outbox.reconcile({ readKey: OUTBOX_READ_KEY }),
};

for await (const line of createInterface({ input: process.stdin })) {
  const [name, ...values] = JSON.parse(line);
  const answer = await commands[name](...values).then(
    (value) => ({ value }),
    (error) => ({ error: error.code ?? String(error) }),
  );
  console.log(JSON.stringify(answer));
}
await db.end();
