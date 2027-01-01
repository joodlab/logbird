import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

/** What is checked. `ingest` and `read` are the two halves of one canary event. */
export const CHECKS = ['readiness', 'worker', 'ingest', 'read'] as const;
export type CheckId = (typeof CHECKS)[number];

/**
 * When a check alerts, from the table in docs/alerts-status.md. `failAfter` counts consecutive failed runs; the worker
 * endpoint already waits three minutes before it answers `late`, so two runs only rule out one bad request.
 */
export const RULES: Record<CheckId, { failAfter: number; priority: 'P1'; title: string; runbook: string }> = {
  readiness: { failAfter: 3, priority: 'P1', title: 'Logbird is not ready', runbook: 'docs/cloud-operations.md#acceptance-and-rollback' },
  worker: { failAfter: 2, priority: 'P1', title: 'The Logbird worker is late', runbook: 'docs/worker-progress.md#when-it-is-late' },
  ingest: {
    failAfter: 2,
    priority: 'P1',
    title: 'Logbird does not accept the canary event',
    runbook: 'docs/cloud-operations.md#acceptance-and-rollback',
  },
  read: {
    failAfter: 2,
    priority: 'P1',
    title: 'An accepted canary event cannot be read',
    runbook: 'docs/cloud-operations.md#acceptance-and-rollback',
  },
};
/** Consecutive passing runs before an alert resolves. */
export const RECOVER_AFTER = 2;
/** An alert that is still open is sent again this often. */
export const REMIND_AFTER_SECONDS = 30 * 60;

export interface Config {
  baseUrl: URL;
  environment: string;
  timeoutMs: number;
  /** An accepted canary event must be readable within this time. */
  readbackSeconds: number;
  canary: { ingestKey: string; readKey: string } | null;
  webhooks: string[];
  heartbeatUrl: string | null;
  statePath: string;
  statusDir: string | null;
  noticesPath: string | null;
  intervalSeconds: number | null;
  dryRun: boolean;
}

export class ConfigError extends Error {}

export const HELP = `Usage: node src/cli.ts --base-url <https://logbird.example> [options]

Checks a Logbird deployment from outside, alerts on failure and recovery, and writes a static status page.

Options
  --base-url <url>      The deployment's public origin (or MONITOR_BASE_URL). https, or http on this machine.
  --environment <name>  Label in alerts. Default: production.
  --state <file>        Where counters and open alerts are kept. Default: ./monitor-state.json.
  --status-dir <dir>    Write status.json and index.html for public hosting.
  --notices <file>      Incident notices written by an operator, shown on the status page.
  --interval <seconds>  Keep running, once every this many seconds (10 or more). Default: run once.
  --timeout-ms <ms>     Limit for each request. Default: 10000.
  --dry-run             Read-only: sends no canary event, alert or heartbeat and writes no file.
  --help

Environment (each secret also as NAME_FILE, a file that holds the value; never as an argument)
  MONITOR_CANARY_INGEST_KEY, MONITOR_CANARY_READ_KEY  Keys of one project used only for this canary. Without both,
                                                      the canary does not run and is reported as not monitored.
  MONITOR_ALERT_WEBHOOK_URLS                          Comma-separated receivers, primary first. Without it, alerts are
                                                      only printed.
  MONITOR_HEARTBEAT_URL                               Requested after every complete run, for a dead man's switch.

Exit code: 0 all checks passed, 1 a check failed, 2 a check could not be evaluated, 3 configuration or state problem,
4 an alert or heartbeat could not be delivered.
`;

const isLoopback = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

/** A secret must not cross the network in clear text, so only https, or http on this machine. */
function endpoint(value: string, name: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a URL.`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname)))
    throw new ConfigError(`${name} must use https (http is accepted for localhost only).`);
  if (url.username || url.password) throw new ConfigError(`${name} must not contain a user name or password.`);
  return url;
}

function positive(value: string | undefined, name: string, fallback: number, min = 1) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min) throw new ConfigError(`${name} must be a whole number of at least ${min}.`);
  return number;
}

type Env = Record<string, string | undefined>;

export function parseConfig(argv: string[], env: Env, readFile: (path: string) => string = (path) => readFileSync(path, 'utf8')): Config {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        'base-url': { type: 'string' },
        environment: { type: 'string' },
        state: { type: 'string' },
        'status-dir': { type: 'string' },
        notices: { type: 'string' },
        interval: { type: 'string' },
        'timeout-ms': { type: 'string' },
        'dry-run': { type: 'boolean' },
      },
    }));
  } catch (error) {
    // parseArgs names the option, never its value.
    throw new ConfigError(error instanceof Error ? error.message : 'Invalid arguments.');
  }
  const text = (name: string) => values[name] as string | undefined;
  const secret = (name: string) => {
    const file = env[`${name}_FILE`];
    if (env[name] && file) throw new ConfigError(`Set ${name} or ${name}_FILE, not both.`);
    if (!file) return env[name]?.trim() || undefined;
    try {
      return readFile(file).trim() || undefined;
    } catch {
      throw new ConfigError(`${name}_FILE cannot be read.`);
    }
  };

  const base = text('base-url') ?? env.MONITOR_BASE_URL;
  if (!base) throw new ConfigError('Set --base-url or MONITOR_BASE_URL.');
  const baseUrl = endpoint(base, 'The base URL');
  if (baseUrl.pathname !== '/' || baseUrl.search || baseUrl.hash) throw new ConfigError('The base URL must be an origin, without a path or query.');

  const ingestKey = secret('MONITOR_CANARY_INGEST_KEY');
  const readKey = secret('MONITOR_CANARY_READ_KEY');
  if (Boolean(ingestKey) !== Boolean(readKey))
    throw new ConfigError('The canary needs both MONITOR_CANARY_INGEST_KEY and MONITOR_CANARY_READ_KEY, of the same project.');

  const webhooks = (secret('MONITOR_ALERT_WEBHOOK_URLS') ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean)
    .map((url, index) => endpoint(url, `Alert receiver ${index + 1}`).href);
  const heartbeat = secret('MONITOR_HEARTBEAT_URL');

  return {
    baseUrl,
    environment: text('environment') ?? 'production',
    timeoutMs: positive(text('timeout-ms'), '--timeout-ms', 10_000, 100),
    readbackSeconds: 30,
    canary: ingestKey && readKey ? { ingestKey, readKey } : null,
    webhooks,
    heartbeatUrl: heartbeat ? endpoint(heartbeat, 'The heartbeat URL').href : null,
    statePath: text('state') ?? 'monitor-state.json',
    statusDir: text('status-dir') ?? null,
    noticesPath: text('notices') ?? null,
    intervalSeconds: text('interval') === undefined ? null : positive(text('interval'), '--interval', 0, 10),
    dryRun: values['dry-run'] === true,
  };
}

/** The checks this configuration runs. A dry run never writes, so it has no canary. */
export const activeChecks = (config: Config): CheckId[] => (config.canary && !config.dryRun ? [...CHECKS] : ['readiness', 'worker']);

/**
 * Replaces every configured secret in a text. Output is built from fixed fields and never from a response, so this is
 * the second guard, for a value that arrives in an error message nobody expected.
 */
export function redactor(config: Pick<Config, 'canary' | 'webhooks' | 'heartbeatUrl'>) {
  const secrets = [config.canary?.ingestKey, config.canary?.readKey, ...config.webhooks, config.heartbeatUrl]
    .filter((value): value is string => Boolean(value))
    // Longest first, so a secret that contains another is replaced whole.
    .sort((a, b) => b.length - a.length);
  return (text: string) => secrets.reduce((result, value) => result.replaceAll(value, '[redacted]'), text);
}
