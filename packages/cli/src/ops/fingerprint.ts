import { createHash } from 'node:crypto';
import { type Check, fail, pass, skipped, warn } from './report.ts';
import { backtick, literal, quoted, rows, type Stores } from './stores.ts';

/** Counts and checksums that describe stored data without holding any of it. */
export interface PostgresPrint {
  version: string;
  tables: Record<string, { columns: string[]; rows: string; hash: string }>;
  /** One line for each column, index, constraint, trigger, function and enum. */
  objects: string[];
  migrations: { name: string; checksum: string; state: 'applied' | 'failed' | 'rolled-back' }[];
}
export interface ClickHousePrint {
  version: string;
  tables: Record<string, { engine: string; definition: string; columns: string[]; rows?: string; hash?: string }>;
  totals: {
    rawRows: string;
    minuteEvents: string;
    expectedEntities: string;
    actualEntities: string;
    expectedAttributes: string;
    actualAttributes: string;
  } | null;
  migrations: string[];
}
export interface Print {
  postgres: PostgresPrint;
  clickhouse: ClickHousePrint;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
export const major = (version: string): number => Number.parseInt(version, 10);

function printPostgres(stores: Stores, database = stores.names.postgres, columnsOf?: PostgresPrint): PostgresPrint {
  const session = "SET TIME ZONE 'UTC'; SET datestyle = 'ISO, YMD';";
  const described = JSON.parse(
    stores.postgres(
      `${session}
WITH tables AS (
  SELECT c.oid, c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
), lines AS (
  SELECT format('column %s.%s %s %s %s', t.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid)) AS line
    FROM tables t JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = t.oid AND d.adnum = a.attnum
  UNION ALL SELECT format('index %s', indexdef) FROM pg_indexes WHERE schemaname = 'public'
  -- Postgres drops redundant parentheses of a check when a dump is loaded, so they are left out here.
  UNION ALL SELECT format('constraint %s %s', conname, CASE contype WHEN 'c' THEN translate(pg_get_constraintdef(oid), '()', '') ELSE pg_get_constraintdef(oid) END) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
  UNION ALL SELECT format('trigger %s %s', pg_get_triggerdef(g.oid), g.tgenabled) FROM pg_trigger g JOIN tables t ON t.oid = g.tgrelid WHERE NOT g.tgisinternal
  UNION ALL SELECT format('function %s %s', p.proname, md5(pg_get_functiondef(p.oid))) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f', 'p')
  UNION ALL SELECT format('enum %s %s', y.typname, string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder))
    FROM pg_type y JOIN pg_enum e ON e.enumtypid = y.oid WHERE y.typnamespace = 'public'::regnamespace GROUP BY y.typname
)
SELECT json_build_object(
  'version', current_setting('server_version'),
  'objects', (SELECT coalesce(json_agg(line), '[]') FROM lines),
  'tables', (SELECT coalesce(json_object_agg(t.relname, (SELECT coalesce(json_agg(a.attname ORDER BY a.attnum), '[]') FROM pg_attribute a
              WHERE a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped)), '{}') FROM tables t));`,
      database,
    ),
  ) as { version: string; objects: string[]; tables: Record<string, string[]> };
  const tables: PostgresPrint['tables'] = {};
  let migrations: PostgresPrint['migrations'] = [];
  const names = Object.keys(described.tables).sort();
  if (names.length) {
    // One statement, so every table is read from the same snapshot.
    const counted = names.map((name) => {
      const present = described.tables[name] as string[];
      // After a migration the rows are compared over the columns they had before it.
      const columns = (columnsOf?.tables[name]?.columns ?? present).filter((column) => present.includes(column));
      tables[name] = { columns, rows: '0', hash: '0' };
      const row = `md5(ROW(${columns.map(quoted).join(', ')})::text)`;
      return `SELECT json_build_object('name', '${name.replaceAll("'", "''")}', 'rows', count(*)::text,
        'hash', coalesce(sum(('x' || left(${row}, 15))::bit(60)::bigint::numeric), 0)::text)::text FROM ${quoted(name)}`;
    });
    const inventory = names.includes('_prisma_migrations')
      ? `SELECT json_build_object('migrations', coalesce(json_agg(json_build_object('name', migration_name, 'checksum', checksum, 'state',
           CASE WHEN rolled_back_at IS NOT NULL THEN 'rolled-back' WHEN finished_at IS NULL THEN 'failed' ELSE 'applied' END)
           ORDER BY migration_name, started_at), '[]'))::text FROM "_prisma_migrations";`
      : '';
    type Line = { name: string; rows: string; hash: string } | { migrations: PostgresPrint['migrations'] };
    for (const line of rows<Line>(stores.postgres(`${session}\n${counted.join('\nUNION ALL ')};\n${inventory}`, database)))
      if ('migrations' in line) migrations = line.migrations;
      else Object.assign(tables[line.name] as object, { rows: line.rows, hash: line.hash });
  }
  return { version: described.version, tables, objects: described.objects.sort(), migrations };
}

/** The logical content of each derived table. Its physical rows change with merges, so they are grouped by their key first. */
const DERIVED: Record<string, string> = {
  events_by_minute: 'project_id, environment, bucket, action, outcome, actor_type, executor_type, sum(events) AS total',
  entities: 'project_id, kind, entity_id, min(first_seen) AS first, max(last_seen) AS last, sum(events) AS total',
  attribute_keys: 'project_id, key, max(last_seen) AS last, sum(count) AS total',
  event_ids: 'project_id, event_id, received_at, timestamp',
};
/** Its rows expire 32 days after they arrive, so an older backup cannot match it. */
const EXPIRING = 'events_lateness_by_hour';

export function printClickHouse(stores: Stores, database = stores.names.clickhouse, columnsOf?: ClickHousePrint): ClickHousePrint {
  const found = rows<{ name: string; engine: string; query: string; columns: string[] }>(
    stores.clickhouse(
      `SELECT name, engine, create_table_query AS query,
              (SELECT groupArray((table, name)) FROM (SELECT table, name FROM system.columns
                 WHERE database = ${literal(database)} AND default_kind NOT IN ('MATERIALIZED', 'ALIAS') ORDER BY table, position)) AS all_columns,
              arrayMap(pair -> pair.2, arrayFilter(pair -> pair.1 = name, all_columns)) AS columns
       FROM system.tables WHERE database = ${literal(database)} ORDER BY name FORMAT JSONEachRow`,
      database,
    ),
  );
  const tables: ClickHousePrint['tables'] = {};
  const counted: string[] = [];
  for (const { name, engine, query, columns: present } of found) {
    const columns = (columnsOf?.tables[name]?.columns ?? present).filter((column) => present.includes(column));
    tables[name] = { engine, columns, definition: sha256(query.replaceAll(`${backtick(database)}.`, '{db}.').replaceAll(`${database}.`, '{db}.')) };
    if (!engine.endsWith('MergeTree') || name === EXPIRING) continue;
    const label = `SELECT ${literal(name)} AS name, toString(count()) AS rows`;
    if (DERIVED[name]) counted.push(`${label}, toString(sum(cityHash64(*))) AS hash FROM (SELECT ${DERIVED[name]} FROM ${name} GROUP BY ALL)`);
    // Rows of the other engines merge by themselves, so they have no lasting checksum. Those of `events` do only for an id stored twice.
    else if (engine === 'MergeTree' || name === 'events')
      counted.push(`${label}, toString(sum(cityHash64(${columns.map(backtick).join(', ')}))) AS hash FROM ${backtick(name)}`);
    else counted.push(`${label}, '' AS hash FROM ${backtick(name)}`);
  }
  const complete = ['events', 'events_by_minute', 'entities', 'attribute_keys'].every((name) => tables[name]);
  const queries = [
    'SELECT version() AS version',
    ...(counted.length ? [`SELECT * FROM (${counted.join('\nUNION ALL ')})`] : []),
    ...(tables.migrations ? ['SELECT groupArray(name) AS migrations FROM (SELECT name FROM migrations ORDER BY name)'] : []),
    // The logical-totals query of docs/self-hosting.md, "Recovery gate with ingress blocked".
    ...(complete
      ? [
          `SELECT toString(count()) AS rawRows, toString((SELECT sum(events) FROM events_by_minute)) AS minuteEvents,
             toString(sum((actor_id != '') + (tenant_id != '') + (executor_id != '') + length(target_ids))) AS expectedEntities,
             toString((SELECT sum(events) FROM entities)) AS actualEntities,
             toString(sum(length(mapKeys(attributes)))) AS expectedAttributes,
             toString((SELECT sum(count) FROM attribute_keys)) AS actualAttributes FROM events`,
        ]
      : []),
  ];
  const print: ClickHousePrint = { version: '', tables, totals: null, migrations: [] };
  type Line = { version: string } | { migrations: string[] } | { name: string; rows: string; hash: string } | NonNullable<ClickHousePrint['totals']>;
  for (const line of rows<Line>(stores.clickhouse(queries.map((query) => `${query} FORMAT JSONEachRow;`).join('\n'), database)))
    if ('version' in line) print.version = line.version;
    else if ('migrations' in line) print.migrations = line.migrations;
    else if ('rawRows' in line) print.totals = line;
    else Object.assign(tables[line.name] as object, { rows: line.rows, ...(line.hash ? { hash: line.hash } : {}) });
  return print;
}

export const printStores = (stores: Stores, database?: string, columnsOf?: Print): Print => ({
  postgres: printPostgres(stores, database, columnsOf?.postgres),
  clickhouse: printClickHouse(stores, database, columnsOf?.clickhouse),
});

/** The derived tables hold what the raw events say. The runbook requires this before writers start again. */
export function rollupCheck(id: string, { totals }: ClickHousePrint): Check {
  if (!totals) return fail(id, 'The event tables are incomplete, so this is not a Logbird event store.');
  const different = [
    ...(totals.rawRows === totals.minuteEvents ? [] : [`${totals.rawRows} events, ${totals.minuteEvents} in events_by_minute`]),
    ...(totals.expectedEntities === totals.actualEntities
      ? []
      : [`${totals.expectedEntities} entity entries expected, ${totals.actualEntities} in entities`]),
    ...(totals.expectedAttributes === totals.actualAttributes
      ? []
      : [`${totals.expectedAttributes} attribute entries expected, ${totals.actualAttributes} in attribute_keys`]),
  ];
  return different.length
    ? fail(
        id,
        `Derived tables disagree with the raw events: ${different.join('; ')}.`,
        'Repair the project with scripts/repair-rollups.ts on the source, then take a new backup.',
      )
    : pass(id, `${totals.rawRows} events agree with the minute, entity and attribute totals.`);
}

const listed = (names: string[]): string => `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}`;

/** Compares two readings of the same data. `migrated` allows what additive migrations change, and reports the rest. */
export function comparePrints(before: Print, after: Print, { migrated }: { migrated: boolean }): Check[] {
  const checks: Check[] = [];
  // Only a migration may add a table.
  const names = (one: object, other: object, log: string) =>
    migrated ? Object.keys(one).filter((name) => name !== log) : [...new Set([...Object.keys(one), ...Object.keys(other)])];
  const pgNames = names(before.postgres.tables, after.postgres.tables, '_prisma_migrations');
  const chNames = names(before.clickhouse.tables, after.clickhouse.tables, 'migrations');
  const total = (count: (string | undefined)[]) => count.reduce((sum, value) => sum + Number(value ?? 0), 0);

  const lost = pgNames.filter((name) => !after.postgres.tables[name] || !before.postgres.tables[name]);
  const fewer = pgNames.filter((name) => !lost.includes(name) && after.postgres.tables[name]?.rows !== before.postgres.tables[name]?.rows);
  const altered = pgNames.filter(
    (name) => !lost.includes(name) && !fewer.includes(name) && after.postgres.tables[name]?.hash !== before.postgres.tables[name]?.hash,
  );
  if (lost.length || fewer.length) checks.push(fail('postgres rows', `Different tables or row counts: ${listed([...lost, ...fewer])}.`));
  else if (altered.length && migrated)
    checks.push(
      warn('postgres rows', `Every row is there. The migrations changed values in ${listed(altered)}. Compare that with the release notes.`),
    );
  else if (altered.length) checks.push(fail('postgres rows', `Same row counts, different content: ${listed(altered)}.`));
  else
    checks.push(
      pass(
        'postgres rows',
        `${total(pgNames.map((name) => before.postgres.tables[name]?.rows))} rows in ${pgNames.length} tables have the same content.`,
      ),
    );

  // The kind and name of every definition that only one side has.
  const only = (one: string[], other: string[]) => one.filter((line) => !other.includes(line)).map((line) => line.split(' ').slice(0, 2).join(' '));
  const different = [
    ...new Set([...only(before.postgres.objects, after.postgres.objects), ...only(after.postgres.objects, before.postgres.objects)]),
  ];
  if (!migrated)
    checks.push(
      major(before.postgres.version) !== major(after.postgres.version)
        ? skipped(
            'postgres schema',
            `Definitions are printed differently by Postgres ${major(before.postgres.version)} and ${major(after.postgres.version)}, so they were not compared.`,
          )
        : different.length === 0
          ? pass('postgres schema', 'Columns, indexes, constraints, triggers, functions and enums are the same.')
          : fail('postgres schema', `Different or missing: ${listed(different)}.`),
    );

  const changed = chNames.filter((name) => {
    const [old, now] = [before.clickhouse.tables[name], after.clickhouse.tables[name]];
    // Merges change the physical row count of a table that has no logical checksum here.
    return !now || now.engine !== old?.engine || now.hash !== old.hash || now.rows !== old.rows;
  });
  const hashed = chNames.filter((name) => before.clickhouse.tables[name]?.hash);
  checks.push(
    changed.length
      ? fail('clickhouse rows', `Different content, row counts or engines: ${listed(changed)}.`)
      : pass('clickhouse rows', `${before.clickhouse.tables.events?.rows ?? 0} events and the logical content of ${listed(hashed)} are the same.`),
  );
  if (!migrated) {
    const redefined = chNames.filter((name) => before.clickhouse.tables[name]?.definition !== after.clickhouse.tables[name]?.definition);
    checks.push(
      redefined.length
        ? fail('clickhouse schema', `Different definitions: ${listed(redefined)}.`)
        : pass('clickhouse schema', `${chNames.length} tables and views have the same definition.`),
    );
  }
  if (before.clickhouse.tables[EXPIRING])
    checks.push(skipped(`clickhouse ${EXPIRING}`, 'Its content was not compared, because its rows expire 32 days after they arrive.'));
  return checks;
}
