import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CheckResult, Outcome } from './checks.ts';
import { CHECKS, type CheckId, RECOVER_AFTER, REMIND_AFTER_SECONDS, RULES } from './config.ts';

export interface CheckState {
  /** Consecutive failed and passed runs. An `unknown` run changes neither. */
  failures: number;
  successes: number;
  /** Start of the current run of failures. */
  failingSince: string | null;
  /** Set while an alert is open: the start of the failures that opened it. */
  firingSince: string | null;
  notifiedAt: string | null;
  lastOkAt: string | null;
  last: { outcome: Outcome; reason: string; at: string } | null;
}
export interface Notification {
  id: string;
  kind: 'fired' | 'reminder' | 'resolved';
  check: CheckId;
  at: string;
  since: string;
  reason: string;
  consecutiveFailures: number;
}
export interface State {
  version: 1;
  checks: Partial<Record<CheckId, CheckState>>;
  /** Alerts not yet accepted by a receiver. Kept across runs so a failed delivery is tried again. */
  outbox: Notification[];
}

const MAX_OUTBOX = 100;
const fresh = (): CheckState => ({ failures: 0, successes: 0, failingSince: null, firingSince: null, notifiedAt: null, lastOkAt: null, last: null });
const emptyState = (): State => ({ version: 1, checks: {}, outbox: [] });

/** Applies one result to one check and returns the alert it causes, if any. */
export function advance(previous: CheckState | undefined, result: CheckResult, at: string): { state: CheckState; notification: Notification | null } {
  const state: CheckState = { ...(previous ?? fresh()), last: { outcome: result.outcome, reason: result.reason, at } };
  const notify = (kind: Notification['kind'], since: string): Notification => {
    state.notifiedAt = at;
    return { id: randomUUID(), kind, check: result.check, at, since, reason: result.reason, consecutiveFailures: state.failures };
  };
  if (result.outcome === 'ok') {
    state.failures = 0;
    state.failingSince = null;
    state.successes += 1;
    state.lastOkAt = at;
    if (state.firingSince && state.successes >= RECOVER_AFTER) {
      const since = state.firingSince;
      state.firingSince = null;
      return { state, notification: notify('resolved', since) };
    }
  } else if (result.outcome === 'fail') {
    state.successes = 0;
    state.failures += 1;
    state.failingSince ??= at;
    if (!state.firingSince && state.failures >= RULES[result.check].failAfter) {
      state.firingSince = state.failingSince;
      return { state, notification: notify('fired', state.firingSince) };
    }
  }
  const reminderDue = state.firingSince && state.notifiedAt && Date.parse(at) - Date.parse(state.notifiedAt) >= REMIND_AFTER_SECONDS * 1000;
  return { state, notification: reminderDue && state.firingSince ? notify('reminder', state.firingSince) : null };
}

/** Applies a run's results. Returns the new state and the alerts dropped because the outbox was full. */
export function applyResults(state: State, results: CheckResult[], at: string): { state: State; dropped: number } {
  const checks = { ...state.checks };
  const outbox = [...state.outbox];
  for (const result of results) {
    const next = advance(checks[result.check], result, at);
    checks[result.check] = next.state;
    if (next.notification) outbox.push(next.notification);
  }
  const dropped = Math.max(0, outbox.length - MAX_OUTBOX);
  return { state: { version: 1, checks, outbox: outbox.slice(dropped) }, dropped };
}

const count = (value: number) => Number.isSafeInteger(value) && value >= 0;
const timestamp = (value: string) => typeof value === 'string' && Number.isFinite(Date.parse(value));

function validCheck(check: CheckState) {
  return (
    check != null &&
    count(check.failures) &&
    count(check.successes) &&
    [check.failingSince, check.firingSince, check.notifiedAt, check.lastOkAt].every((at) => at === null || timestamp(at)) &&
    (check.last === null ||
      (check.last != null &&
        ['ok', 'fail', 'unknown'].includes(check.last.outcome) &&
        typeof check.last.reason === 'string' &&
        timestamp(check.last.at)))
  );
}

function validNotification(item: Notification) {
  return (
    item != null &&
    CHECKS.includes(item.check) &&
    ['fired', 'reminder', 'resolved'].includes(item.kind) &&
    typeof item.id === 'string' &&
    typeof item.reason === 'string' &&
    timestamp(item.at) &&
    timestamp(item.since) &&
    count(item.consecutiveFailures)
  );
}

function isState(value: unknown): value is State {
  if (typeof value !== 'object' || value === null) return false;
  const { version, checks, outbox } = value as Partial<State>;
  return (
    version === 1 &&
    typeof checks === 'object' &&
    checks !== null &&
    !Array.isArray(checks) &&
    Array.isArray(outbox) &&
    outbox.every(validNotification) &&
    Object.entries(checks).every(([id, check]) => CHECKS.includes(id as CheckId) && validCheck(check))
  );
}

/**
 * Reads the state. A missing file is a first run. An unreadable one is moved aside and the monitor starts again: an
 * alert may then be sent twice, which is better than a monitor that stays silent.
 */
export function loadState(path: string, keepCorrupt = true): { state: State; reset: boolean } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: emptyState(), reset: false };
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isState(parsed)) return { state: parsed, reset: false };
  } catch {
    // Handled below with a state of the wrong shape.
  }
  if (keepCorrupt) renameSync(path, `${path}.corrupt-${Date.now()}`);
  return { state: emptyState(), reset: true };
}

/** Writes a file so a reader sees the old or the new content, never a part. */
export function writeAtomic(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content);
  renameSync(temporary, path);
}
export const saveState = (path: string, state: State) => writeAtomic(path, `${JSON.stringify(state, null, 2)}\n`);

const LOCK_STALE_MS = 5 * 60 * 1000;

/**
 * One run at a time per state file, so two overlapping runs cannot count the same failure twice. Returns the release
 * function, or null when another run holds the lock. A lock older than five minutes belongs to a run that died.
 */
export function acquireLock(statePath: string, now = Date.now()): (() => void) | null {
  const path = `${statePath}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  for (const attempt of [1, 2]) {
    try {
      writeFileSync(path, `${process.pid}\n`, { flag: 'wx' });
      return () => rmSync(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // A lock released since the failed write has no age and is simply tried again.
      const createdAt = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      if (attempt === 2 || now - createdAt < LOCK_STALE_MS) return null;
      rmSync(path, { force: true });
    }
  }
  return null;
}
