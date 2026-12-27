/** node-postgres: a `PoolClient` or `Client`, or a `Pool` where no transaction is needed. */
export interface PgClient {
  query(text: string, values: string[]): Promise<{ rows: unknown[] }>;
}
/** Prisma 6 or 7: the client, or the `tx` of an interactive transaction. */
export interface PrismaSqlClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: string[]): PromiseLike<T>;
}
export type SqlClient = PgClient | PrismaSqlClient;

export type OutboxErrorCode = 'options_invalid' | 'transaction_required' | 'id_conflict' | 'not_correctable' | 'delivery_not_configured';
export class OutboxError extends Error {
  readonly code: OutboxErrorCode;
  constructor(code: OutboxErrorCode, message: string) {
    super(message);
    this.name = 'OutboxError';
    this.code = code;
  }
}

/**
 * Runs one statement and returns its rows as JSON. `statement` is a list of CTEs, the last one named `result`. Every
 * parameter is text and every row comes back as JSON text, so node-postgres and Prisma cannot type a value differently.
 */
export async function run<Row>(client: SqlClient, statement: string, values: string[]): Promise<Row[]> {
  const text = `WITH ${statement} SELECT coalesce(json_agg(result), '[]')::text AS rows FROM result`;
  const rows = '$queryRawUnsafe' in client ? await client.$queryRawUnsafe(text, ...values) : (await client.query(text, values)).rows;
  const [first] = rows as { rows: string }[];
  return first ? (JSON.parse(first.rows) as Row[]) : [];
}

/** Refuses a client that is recognizably outside a transaction. A bare client whose state cannot be read is accepted. */
export function requireTransaction(client: SqlClient): void {
  const state = client as { $connect?: unknown; totalCount?: unknown; getTransactionStatus?: () => unknown };
  const outside =
    '$queryRawUnsafe' in client
      ? typeof state.$connect === 'function'
      : typeof state.totalCount === 'number' || (typeof state.getTransactionStatus === 'function' && state.getTransactionStatus() === 'I');
  if (outside)
    throw new OutboxError(
      'transaction_required',
      'enqueue() needs the client of the open business transaction. Use enqueueStandalone() for an event with no business write.',
    );
}

const TABLE = /^(?:([a-z_][a-z0-9_]{0,62})\.)?([a-z_][a-z0-9_]{0,40})$/;

export function parseTable(table: string): { name: string; quoted: string } {
  const [, schema, name] = TABLE.exec(table) ?? [];
  if (!name) throw new OutboxError('options_invalid', 'table must be a lowercase name of at most 41 characters, optionally with a schema');
  return { name, quoted: schema ? `"${schema}"."${name}"` : `"${name}"` };
}

export const DEFAULT_TABLE = 'logbird_outbox';

/** The DDL of the outbox table. Add it to your own migrations: the library never changes your schema. */
export function outboxSchemaSql(table = DEFAULT_TABLE): string {
  const { name, quoted } = parseTable(table);
  return `CREATE TABLE ${quoted} (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The event id and its exact JSON text. Never updated.
  id text NOT NULL CONSTRAINT "${name}_id_key" UNIQUE,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'pending' CONSTRAINT "${name}_state_check" CHECK (state IN ('pending', 'delivered', 'rejected')),
  -- When the event may be sent next. While lease_token is set, when that lease expires.
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token text,
  attempts integer NOT NULL DEFAULT 0,
  last_attempt_at timestamptz,
  last_error text,
  last_status integer,
  settled_at timestamptz,
  -- Ingest warning codes from the receipt of a delivered event, comma separated.
  warnings text,
  reject_code text,
  resolved_at timestamptz,
  corrected_by text,
  dismiss_reason text
);
CREATE INDEX "${name}_pending_idx" ON ${quoted} (available_at, seq) WHERE state = 'pending';
CREATE INDEX "${name}_delivered_idx" ON ${quoted} (settled_at, seq) WHERE state = 'delivered';
CREATE INDEX "${name}_rejected_idx" ON ${quoted} (seq) WHERE state = 'rejected';
`;
}
