import { CliError } from '../files.ts';
import { type Containers, type Environment, reason, type Result, type Shell, type Target } from './installation.ts';

/** Database names reach SQL and shell commands, so only plain ones are accepted. */
export function databaseName(name: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) throw new CliError('A database name may hold lowercase letters, digits and underscores only.');
  return name;
}
export const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;
export const backtick = (name: string): string => `\`${name.replaceAll('\\', '\\\\').replaceAll('`', '\\`')}\``;
export const literal = (text: string): string => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

export interface Stores {
  containers: Containers;
  names: { postgres: string; clickhouse: string };
  /** Runs a script in psql and returns its unaligned output. */
  postgres(sql: string, database?: string): string;
  /** Runs statements in clickhouse-client and returns their output. */
  clickhouse(sql: string, database?: string): string;
  /** Runs a program inside a container. The caller checks the result. */
  inside(service: 'postgres' | 'clickhouse', command: string[]): Result;
  copyOut(service: 'postgres' | 'clickhouse', from: string, to: string): void;
  copyIn(service: 'postgres' | 'clickhouse', from: string, to: string): void;
  postgresUser: string;
}

/** The names and user in the environment file, read as the Compose files read them. */
function databaseSettings(env: Environment): { postgres: string; postgresUser: string; clickhouse: string; clickhouseUser: string } {
  let url: URL | undefined;
  try {
    if (env.DATABASE_URL) url = new URL(env.DATABASE_URL);
  } catch {
    throw new CliError('DATABASE_URL in the environment file is not a valid URL.');
  }
  return {
    postgres: databaseName(url ? decodeURIComponent(url.pathname.slice(1)) : env.POSTGRES_DB || 'logbird'),
    postgresUser: url?.username ? decodeURIComponent(url.username) : env.POSTGRES_USER || 'logbird',
    clickhouse: databaseName(env.CLICKHOUSE_DATABASE || 'logbird'),
    clickhouseUser: env.CLICKHOUSE_USER || 'logbird',
  };
}

export function openStores(target: Target, containers: Containers, run: Shell): Stores {
  const settings = databaseSettings(target.env);
  // By name only: Docker reads the value from this process, so it is on no command line.
  const access = { CLICKHOUSE_USER: settings.clickhouseUser, CLICKHOUSE_PASSWORD: target.env.CLICKHOUSE_PASSWORD ?? '' };
  const must = (what: string, result: Result): string => {
    if (result.code !== 0) throw new CliError(`${what} failed: ${reason(result, target.env)}`);
    return result.out;
  };
  return {
    containers,
    names: { postgres: settings.postgres, clickhouse: settings.clickhouse },
    postgresUser: settings.postgresUser,
    postgres: (sql, database = settings.postgres) =>
      must(
        'A Postgres query',
        run(
          'docker',
          ['exec', '-i', containers.postgres, 'psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-U', settings.postgresUser, '-d', database],
          {
            input: sql,
          },
        ),
      ).trim(),
    clickhouse: (sql, database = settings.clickhouse) =>
      must(
        'A ClickHouse query',
        run(
          'docker',
          [
            'exec',
            '-i',
            '-e',
            'CLICKHOUSE_USER',
            '-e',
            'CLICKHOUSE_PASSWORD',
            containers.clickhouse,
            'clickhouse-client',
            '--database',
            database,
            '--multiquery',
          ],
          { input: sql, env: access },
        ),
      ).trim(),
    inside: (service, command) => run('docker', ['exec', containers[service], ...command]),
    copyOut: (service, from, to) => void must('Copying a file from a container', run('docker', ['cp', `${containers[service]}:${from}`, to])),
    copyIn: (service, from, to) => void must('Copying a file into a container', run('docker', ['cp', from, `${containers[service]}:${to}`])),
  };
}

export const rows = <T>(text: string): T[] =>
  text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);

export interface Facts {
  /** `id` names the database itself. Another server, or a restored copy, has another one. */
  postgres: { id: string; version: string; free: number; used: number; exists: boolean };
  clickhouse: {
    id: string;
    version: string;
    free: number;
    used: number;
    exists: boolean;
    disk: string;
    backups: string;
    pending: number;
    leftovers: string[];
  };
}
/** What the checks need to know about both servers, in one call each. `exists` is about `candidate`, a name for a new database. */
export function facts(stores: Stores, candidate = ''): Facts {
  const { postgres, clickhouse } = stores.names;
  const [answer, cluster] = stores
    .postgres(
      `SELECT json_build_object('version', current_setting('server_version'),
         'oid', (SELECT oid FROM pg_database WHERE datname = '${postgres}'),
         'used', (SELECT pg_database_size(oid) FROM pg_database WHERE datname = '${postgres}'),
         'exists', EXISTS (SELECT FROM pg_database WHERE datname = '${candidate}'));
SELECT has_function_privilege('pg_control_system()', 'EXECUTE') AS readable \\gset
\\if :readable
SELECT system_identifier FROM pg_control_system();
\\endif`,
      'postgres',
    )
    .split('\n') as [string, string?];
  const database = JSON.parse(answer) as { oid: number | string; version: string; used: number | null; exists: boolean };
  const df = stores.inside('postgres', ['sh', '-c', 'df -Pk "$PGDATA" | tail -n 1']);
  const [found] = rows<{
    id: string;
    version: string;
    free: string;
    used: string;
    exists: number;
    disk: string;
    backups: string;
    pending: string;
    leftovers: string[];
  }>(
    stores.clickhouse(
      `SELECT version() AS version,
        concat(toString(serverUUID()), '/', (SELECT toString(any(uuid)) FROM system.databases WHERE name = ${literal(clickhouse)})) AS id,
        (SELECT toString(any(unreserved_space)) FROM system.disks WHERE name = 'default') AS free,
        (SELECT toString(sum(bytes_on_disk)) FROM system.parts WHERE active AND database = ${literal(clickhouse)}) AS used,
        (SELECT count() FROM system.databases WHERE name = ${literal(candidate)}) > 0 AS exists,
        (SELECT any(path) FROM system.disks WHERE name = 'default') AS disk,
        (SELECT any(path) FROM system.disks WHERE name = 'backups') AS backups,
        (SELECT toString(count()) FROM system.mutations WHERE database = ${literal(clickhouse)} AND NOT is_done) AS pending,
        (SELECT groupArray(name) FROM system.tables WHERE database = ${literal(clickhouse)}
          AND (match(name, '^event_ids_v[23](_mv)?$') OR name IN ('events_restore_staging', 'lateness_restore_check'))) AS leftovers
       FORMAT JSONEachRow`,
      'default',
    ),
  );
  if (!found) throw new CliError('ClickHouse did not describe itself.');
  return {
    // A user without the right to read the cluster's identifier leaves only the database's own.
    postgres: {
      id: `${cluster ?? 'unknown'}/${database.oid}`,
      version: database.version,
      used: database.used ?? 0,
      exists: database.exists,
      free: Number(df.out.trim().split(/\s+/).at(-3)) * 1024,
    },
    clickhouse: {
      ...found,
      free: Number(found.free),
      used: Number(found.used),
      pending: Number(found.pending),
      exists: Boolean(found.exists),
    },
  };
}
export const size = (bytes: number): string =>
  !Number.isFinite(bytes)
    ? 'an unknown size'
    : bytes < 1e6
      ? `${Math.ceil(bytes / 1e3)} kB`
      : bytes < 1e9
        ? `${(bytes / 1e6).toFixed(1)} MB`
        : `${(bytes / 1e9).toFixed(1)} GB`;
