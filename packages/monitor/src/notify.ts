import type { Fetch } from './checks.ts';
import { type Config, RULES } from './config.ts';
import type { Notification } from './state.ts';

/** What a receiver gets. Fixed fields only: no response text, key, event id or URL. */
export function alertPayload(notification: Notification, config: Pick<Config, 'environment'>) {
  const rule = RULES[notification.check];
  return {
    source: 'logbird-monitor',
    environment: config.environment,
    id: notification.id,
    // The same for every message about one problem, so a receiver can group them.
    dedupKey: `logbird/${config.environment}/${notification.check}`,
    kind: notification.kind,
    check: notification.check,
    priority: rule.priority,
    title: notification.kind === 'resolved' ? `Resolved: ${rule.title}` : rule.title,
    reason: notification.reason,
    since: notification.since,
    at: notification.at,
    consecutiveFailures: notification.consecutiveFailures,
    runbook: rule.runbook,
  };
}
export type AlertPayload = ReturnType<typeof alertPayload>;

async function accepted(fetchImpl: Fetch, url: string, timeoutMs: number, init: RequestInit = {}) {
  try {
    const response = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

export interface Delivery {
  /** Alerts no receiver accepted. They stay in the outbox for the next run. */
  undelivered: Notification[];
  /** One entry per refused attempt: the receiver's position (1 is the primary), never its URL. */
  failures: { id: string; receiver: number }[];
}

/**
 * Sends every waiting alert to every receiver. An alert is delivered once any receiver accepts it, so a broken backup
 * does not repeat it to the primary forever. Without a receiver the printed line is the delivery.
 */
export async function deliver(fetchImpl: Fetch, config: Config, outbox: Notification[]): Promise<Delivery> {
  const delivery: Delivery = { undelivered: [], failures: [] };
  if (!config.webhooks.length) return delivery;
  for (const notification of outbox) {
    const body = JSON.stringify(alertPayload(notification, config));
    const results = await Promise.all(
      config.webhooks.map((url) =>
        accepted(fetchImpl, url, config.timeoutMs, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }),
      ),
    );
    results.forEach((success, index) => {
      if (!success) delivery.failures.push({ id: notification.id, receiver: index + 1 });
    });
    if (!results.includes(true)) delivery.undelivered.push(notification);
  }
  return delivery;
}

/** Tells a dead man's switch that a complete run happened. Its silence is the alert for a monitor that stopped. */
export const heartbeat = (fetchImpl: Fetch, config: Config) =>
  config.heartbeatUrl ? accepted(fetchImpl, config.heartbeatUrl, config.timeoutMs) : Promise.resolve(true);
