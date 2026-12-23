import { statSync } from 'node:fs';
import { join } from 'node:path';
import { checkoutVersion, composeArgs, type Environment, reason, type Shell, type Target } from './installation.ts';
import { type Check, fail, type OpsReport, pass, report, skipped, warn } from './report.ts';

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Reads the settings and never prints the value of a secret. */
export function environmentChecks(env: Environment, compose: boolean): Check[] {
  const checks: Check[] = [];
  const secret = env.BETTER_AUTH_SECRET ?? '';
  checks.push(
    secret.length >= 32
      ? pass('BETTER_AUTH_SECRET', 'Set, and long enough.')
      : fail(
          'BETTER_AUTH_SECRET',
          secret ? 'Shorter than 32 characters.' : 'Not set.',
          'Run sh scripts/selfhost-init.sh. It fills empty secrets and keeps the others.',
        ),
  );
  const needed = compose ? ['POSTGRES_PASSWORD', 'CLICKHOUSE_PASSWORD'] : ['DATABASE_URL', 'CLICKHOUSE_URL', 'REDIS_URL'];
  const empty = needed.filter((name) => !env[name]);
  checks.push(
    empty.length
      ? fail('data services', `Not set: ${empty.join(', ')}.`, 'See "Environment reference" in docs/self-hosting.md.')
      : pass('data services', `${needed.join(', ')} are set.`),
  );
  const query = env.CLICKHOUSE_QUERY_PASSWORD ?? '';
  checks.push(
    /^[a-f0-9]{64}$/.test(query)
      ? pass('CLICKHOUSE_QUERY_PASSWORD', 'Set, in the expected format.')
      : (compose ? fail : warn)(
          'CLICKHOUSE_QUERY_PASSWORD',
          query ? 'Not 64 lowercase hexadecimal characters.' : 'Not set, so SQL mode is off.',
          'Do not replace it when the ClickHouse user logbird_query exists: restore the value it was created with.',
        ),
  );
  let url: URL | undefined;
  try {
    url = new URL(env.APP_URL || 'http://localhost:4600');
  } catch {
    checks.push(fail('APP_URL', 'Not a valid URL.'));
  }
  const open = url !== undefined && !LOCAL.has(url.hostname);
  if (url)
    checks.push(
      open && url.protocol !== 'https:'
        ? fail('APP_URL', 'A public origin needs https.', 'Sign-in cookies and origin checks depend on it.')
        : pass('APP_URL', `${url.origin}`),
    );
  if (env.AUTH_LOG_SIGN_IN_CODES === 'true')
    checks.push(
      (open ? fail : warn)(
        'sign-in codes',
        'AUTH_LOG_SIGN_IN_CODES is true, so everyone who reads the logs can sign in.',
        'Set SMTP_HOST and switch it off.',
      ),
    );
  else
    checks.push(
      env.SMTP_HOST
        ? pass('sign-in codes', 'SMTP is configured. Delivery was not tried.')
        : fail(
            'sign-in codes',
            'SMTP_HOST is empty, so nobody receives a code.',
            'Configure SMTP, or set AUTH_LOG_SIGN_IN_CODES=true for a private evaluation.',
          ),
    );
  if (open && env.SMTP_HOST && env.SMTP_SECURE !== 'true' && env.SMTP_REQUIRE_TLS !== 'true')
    checks.push(
      warn(
        'SMTP TLS',
        'A downgraded connection can expose the credentials.',
        'Set SMTP_REQUIRE_TLS=true for port 587, or SMTP_SECURE=true for port 465.',
      ),
    );
  if (open && env.AUTH_SIGNUP !== 'restricted')
    checks.push(warn('sign-up', 'Everyone with an email address can create an account.', 'Set AUTH_SIGNUP=restricted and AUTH_SIGNUP_DOMAINS.'));
  if (/^(?:(?:https?:\/\/)?(?:(?:index|registry-1)\.)?docker\.io\/)?logbird\/*$/i.test(env.LOGBIRD_IMAGE_REGISTRY ?? ''))
    checks.push(
      fail('LOGBIRD_IMAGE_REGISTRY', 'It names the old Docker Hub namespace, which is not verified.', 'Remove the line to use ghcr.io/joodlab.'),
    );
  return checks;
}

interface Service {
  Service: string;
  State: string;
  Health: string;
  Image: string;
}
function composeChecks(target: Target, run: Shell): Check[] {
  const version = run('docker', ['compose', 'version', '--short']);
  if (version.code !== 0) return [fail('docker compose', reason(version, target.env), 'Install Docker Engine with Compose 2.24.4 or newer.')];
  const [a = 0, b = 0, c = 0] = version.out.trim().replace(/^v/, '').split(/[.-]/).map(Number);
  const checks = [
    a > 2 || (a === 2 && (b > 24 || (b === 24 && c >= 4)))
      ? pass('docker compose', version.out.trim())
      : fail('docker compose', `${version.out.trim()} is too old.`, 'Install 2.24.4 or newer.'),
  ];
  const listed = run('docker', [...composeArgs(target), 'ps', '--all', '--format', 'json'], { cwd: target.root });
  if (listed.code !== 0) return [...checks, fail('services', reason(listed, target.env))];
  const services = listed.out
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Service);
  if (!services.length)
    return [
      ...checks,
      fail(
        'services',
        'Compose has no container for this installation.',
        'Give its --project, --env-file and --compose-file, or start it as docs/self-hosting.md describes.',
      ),
    ];
  for (const name of ['app', 'server', 'worker']) {
    const service = services.find((item) => item.Service === name);
    checks.push(
      service?.State === 'running' && (service.Health === 'healthy' || service.Health === '')
        ? pass(`service ${name}`, `Running from ${service.Image}${service.Health ? ', and healthy' : ''}.`)
        : fail(
            `service ${name}`,
            service ? `${service.State}${service.Health ? `, ${service.Health}` : ''}.` : 'It has no container.',
            `Read its log: docker compose logs ${name}`,
          ),
    );
  }
  for (const name of ['LOGBIRD_VERSION', 'LOGBIRD_IMAGE_REGISTRY'])
    if (process.env[name] && process.env[name] !== target.env[name])
      checks.push(warn(name, 'Your shell sets another value than the environment file, and Compose uses the shell’s.', `Unset ${name}.`));
  return checks;
}

const FIXES: Record<string, string> = {
  postgres: 'Check the Postgres container and DATABASE_URL.',
  clickhouse: 'Check the ClickHouse container, its memory and CLICKHOUSE_URL.',
  redis: 'Check the Redis container and REDIS_URL.',
};
export async function readinessChecks(origin: string): Promise<Check[]> {
  const get = async (path: string) => {
    const response = await fetch(new URL(path, origin), { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
    return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null };
  };
  try {
    const live = await get('/livez');
    if (live.status !== 200 || live.body?.status !== 'ok')
      return [fail('livez', `${origin} answered ${live.status}, and not as Logbird does.`, 'Check the address, the proxy and the server log.')];
    const ready = await get('/readyz');
    const states = (ready.body?.checks ?? {}) as Record<string, boolean>;
    const down = ['postgres', 'clickhouse', 'redis'].filter((name) => states[name] !== true);
    const checks = [
      pass('livez', `${origin} answers.`),
      ready.status === 200 && !down.length
        ? pass('readyz', 'The server reaches Postgres, ClickHouse and Redis.')
        : fail('readyz', `The server does not reach ${down.join(', ') || 'its stores'}.`, down.map((name) => FIXES[name]).join(' ')),
    ];
    const repairs = (ready.body?.maintenance as { failedIngestRepairs?: { count?: number } } | undefined)?.failedIngestRepairs?.count;
    if (repairs)
      checks.push(
        warn(
          'ingest repairs',
          `Reads of ${repairs} projects are blocked by a failed repair.`,
          'See "Bounded ambiguous writes" in docs/ingest-identity.md.',
        ),
      );
    return checks;
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    return [
      fail('livez', `${origin} did not answer${cause ? ` (${cause})` : ''}.`, 'Check that the app is running and that this machine can reach it.'),
    ];
  }
}

/** One fictional event through the public API and back, with scripts/smoke-prod.ts. */
function roundTrip(target: Target, run: Shell, origin: string): Check {
  const { LOGBIRD_INGEST_KEY: ingest = '', LOGBIRD_READ_KEY: read = '' } = process.env;
  if (!ingest || !read)
    return fail(
      'round trip',
      'LOGBIRD_INGEST_KEY and LOGBIRD_READ_KEY are not both set in your shell.',
      'Create an ingest key and a read key in a test project, and export them.',
    );
  const env = { BASE_URL: origin, SMOKE_EMAIL: '', SMOKE_COOKIE: '', SMOKE_PROJECT_ID: '' };
  const result = run(process.execPath, ['--disable-warning=ExperimentalWarning', join(target.root, 'scripts', 'smoke-prod.ts')], {
    cwd: target.root,
    env,
  });
  // The script also ends well when it skipped the event, so its own line decides.
  return result.code === 0 && result.out.includes('PASS ingest + read')
    ? pass('round trip', 'An event was accepted and read back by its id.')
    : fail(
        'round trip',
        `scripts/smoke-prod.ts did not read the event back: ${reason(result, { ...target.env, INGEST_KEY: ingest, READ_KEY: read })}`,
      );
}

export async function runDoctor(target: Target, run: Shell, options: { url?: string; execute: boolean }): Promise<OpsReport> {
  const compose = !target.postgresContainer && !target.env.DATABASE_URL;
  const checks = environmentChecks(target.env, compose);
  if (process.platform !== 'win32')
    checks.unshift(
      statSync(target.envFile).mode & 0o077
        ? warn('environment file', 'Other users of this machine can read it.', `chmod 600 ${target.envFile}`)
        : pass('environment file', 'Only its owner can read it.'),
    );
  if (compose) checks.push(...composeChecks(target, run));
  else checks.push(skipped('services', 'The databases are outside this Compose file, so its services were not listed.'));
  const local = `http://127.0.0.1:${target.env.LOGBIRD_HTTP_PORT || '4600'}`;
  const origin = new URL(options.url ?? local).origin;
  const readiness = await readinessChecks(origin);
  checks.push(...readiness);
  const reachable = readiness.every((check) => check.status !== 'fail');
  checks.push(
    options.execute && reachable
      ? roundTrip(target, run, origin)
      : skipped(
          'round trip',
          'No event was sent.',
          'Set LOGBIRD_INGEST_KEY and LOGBIRD_READ_KEY of a test project and add --execute. The event stays in that project.',
        ),
  );
  return report('doctor', { executed: options.execute, checks, data: { version: checkoutVersion(target.root), origin } });
}
