import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Fetch, runChecks } from './checks.ts';
import { activeChecks, CHECKS, type Config, redactor } from './config.ts';
import { alertPayload, deliver, heartbeat } from './notify.ts';
import { acquireLock, applyResults, loadState, saveState, writeAtomic } from './state.ts';
import { type Notice, parseNotices, publicStatus, renderHtml } from './status.ts';

export interface Dependencies {
  fetch: Fetch;
  now: () => Date;
  /** Receives one JSON line per event. */
  print: (line: string) => void;
  /** Pause between canary read attempts; tests shorten it. */
  pollMs?: number;
}

export const EXIT = { ok: 0, failed: 1, unknown: 2, problem: 3, undelivered: 4 } as const;

/**
 * The notices to publish. When the operator's file cannot be used, the notices already on the page stay: an incident
 * notice must not disappear because of a typing mistake.
 */
function readNotices(config: Config, statusPath: string): { notices: Notice[]; error: string | null } {
  if (!config.noticesPath) return { notices: [], error: null };
  try {
    return { notices: parseNotices(readFileSync(config.noticesPath, 'utf8')), error: null };
  } catch (error) {
    const reason =
      error instanceof SyntaxError ? 'Notices file: not valid JSON.' : error instanceof Error ? error.message : 'Notices file: unreadable.';
    try {
      const published = JSON.parse(readFileSync(statusPath, 'utf8')) as { notices?: unknown };
      return { notices: parseNotices(JSON.stringify(published.notices ?? [])), error: reason };
    } catch {
      return { notices: [], error: reason };
    }
  }
}

/** One run: check, alert, publish. Returns the exit code. */
export async function runOnce(config: Config, { fetch, now, print, pollMs }: Dependencies): Promise<number> {
  const redact = redactor(config);
  const log = (event: string, fields: object = {}) => print(redact(JSON.stringify({ event, ...fields })));

  const release = config.dryRun ? () => undefined : acquireLock(config.statePath);
  if (!release) {
    log('run.skipped', { reason: 'Another run holds the state lock.' });
    return EXIT.problem;
  }
  try {
    const loaded = loadState(config.statePath, !config.dryRun);
    if (loaded.reset) log('state.reset', { reason: 'The state file was unreadable and was moved aside. Open alerts may be sent again.' });

    const results = await runChecks(fetch, config, pollMs);
    const at = now().toISOString();
    for (const result of results) log('check', result);

    const applied = applyResults(loaded.state, results, at);
    const waiting = new Set(loaded.state.outbox.map((notification) => notification.id));
    for (const notification of applied.state.outbox)
      if (!waiting.has(notification.id)) log(`alert.${notification.kind}`, alertPayload(notification, config));
    if (applied.dropped) log('alert.dropped', { count: applied.dropped });

    const active = activeChecks(config);
    let problem = false;
    let undelivered = false;
    let state = applied.state;
    const statusPath = config.statusDir ? join(config.statusDir, 'status.json') : null;
    const { notices, error } = statusPath ? readNotices(config, statusPath) : { notices: [], error: null };
    if (error) {
      problem = true;
      log('notices.invalid', { reason: error });
    }
    // Five missed runs, and never less than five minutes, before a reader is told the page is out of date.
    const status = publicStatus(state, active, notices, at, Math.max(300, (config.intervalSeconds ?? 60) * 5));

    if (config.dryRun) {
      log('status.dry_run', { overall: status.overall, components: status.components });
    } else {
      const delivery = await deliver(fetch, config, state.outbox);
      for (const failure of delivery.failures) log('alert.delivery_failed', failure);
      state = { ...state, outbox: delivery.undelivered };
      undelivered = delivery.undelivered.length > 0;
      saveState(config.statePath, state);
      if (statusPath) {
        writeAtomic(statusPath, redact(`${JSON.stringify(status, null, 2)}\n`));
        writeAtomic(join(dirname(statusPath), 'index.html'), redact(renderHtml(status)));
      }
      // No heartbeat while an alert waits: the dead man's switch then reports what the receivers could not.
      if (!(undelivered || (await heartbeat(fetch, config)))) {
        undelivered = true;
        log('heartbeat.failed');
      }
    }

    const outcomes = results.map((result) => result.outcome);
    const exitCode = undelivered
      ? EXIT.undelivered
      : outcomes.includes('fail')
        ? EXIT.failed
        : outcomes.includes('unknown')
          ? EXIT.unknown
          : problem
            ? EXIT.problem
            : EXIT.ok;
    log('run', {
      at,
      environment: config.environment,
      status: outcomes.includes('fail') ? 'fail' : outcomes.includes('unknown') ? 'unknown' : 'ok',
      notMonitored: CHECKS.filter((check) => !active.includes(check)),
      openAlerts: active.filter((check) => state.checks[check]?.firingSince),
      undeliveredAlerts: state.outbox.length,
      exitCode,
    });
    return exitCode;
  } finally {
    release();
  }
}
