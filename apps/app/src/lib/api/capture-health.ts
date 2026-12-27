import type { AlertOverview, AlertRule, CaptureHealth, CaptureProblem, CaptureSourceHealth } from '@logbird/contracts';
import { formatDuration, formatRelative, pluralize } from '@/lib/format';

/** Why events or alerts may be missing: something a reader can act on. */
export interface DeliveryProblem {
  key: string;
  /** The application, or the channel that sends alerts. */
  name: string;
  kind: 'source' | 'webhook' | 'email';
  detail: string;
  severity: 'warning' | 'critical';
}

const UNKNOWN: Record<Exclude<CaptureProblem, 'warning' | 'critical'>, string> = {
  missing: 'No delivery report has arrived',
  unreadable: 'The last delivery report could not be read',
  stale: 'Delivery reports stopped arriving',
  no_data: 'The application has not recorded any events',
};

/** A `capture_health` alert or source, in words. The counts come from the report when it is still current. */
export function captureProblemText(problem: CaptureProblem, undelivered?: number): string {
  if (problem !== 'warning' && problem !== 'critical') return UNKNOWN[problem];
  return undelivered ? `${pluralize(undelivered, 'event')} not delivered` : 'Events are not being delivered';
}

function reportText({ pending, rejected }: CaptureHealth): string {
  const parts = [
    rejected.unresolved ? `${pluralize(rejected.unresolved, 'event')} rejected` : '',
    pending.count
      ? `${pluralize(pending.count, 'event')} waiting${pending.oldestAgeSeconds ? `, the oldest for ${formatDuration(pending.oldestAgeSeconds * 1000)}` : ''}`
      : '',
  ].filter(Boolean);
  return parts.join('. ') || captureProblemText('warning');
}

export function sourceProblem(source: CaptureSourceHealth): DeliveryProblem | null {
  if (source.state === 'ok') return null;
  const reason = source.unknownReason;
  const detail =
    source.state === 'unknown'
      ? `${UNKNOWN[reason ?? 'unreadable']}${reason === 'stale' && source.receivedAt ? `, the last was ${formatRelative(source.receivedAt)}` : ''}`
      : source.report
        ? reportText(source.report)
        : captureProblemText(source.state);
  return {
    key: `source:${source.source}`,
    name: source.source,
    kind: 'source',
    detail,
    severity: source.state === 'critical' ? 'critical' : 'warning',
  };
}

const CHANNEL: Record<
  Exclude<AlertOverview['delivery']['email']['status'], 'ok' | 'unknown'>,
  { detail: string; severity: DeliveryProblem['severity'] }
> = {
  delayed: { detail: 'Messages are late', severity: 'warning' },
  failing: { detail: 'The last message could not be sent', severity: 'critical' },
  held: { detail: 'Paused until its settings are reviewed', severity: 'critical' },
  disabled: { detail: 'Turned off', severity: 'critical' },
};

/**
 * Applications whose events may be missing, then the channels that enabled rules send to and cannot rely on. A channel no
 * rule uses is not an alerting problem; `unknown` only means nothing was sent lately.
 */
export function deliveryProblems(overview: AlertOverview, rules: readonly Pick<AlertRule, 'enabled' | 'channels'>[]): DeliveryProblem[] {
  const enabled = rules.filter((rule) => rule.enabled);
  const usedWebhooks = new Set(enabled.flatMap((rule) => rule.channels.webhookEndpointIds));
  const problems = overview.capture.flatMap((source) => sourceProblem(source) ?? []);
  const { email, webhooks } = overview.delivery;
  if (enabled.some((rule) => rule.channels.emails.length) && email.status !== 'ok' && email.status !== 'unknown') {
    const { detail, severity } = CHANNEL[email.status];
    problems.push({
      key: 'email',
      name: 'Alert emails',
      kind: 'email',
      detail: email.status === 'disabled' ? 'Email is not set up on this server' : detail,
      severity,
    });
  }
  for (const webhook of webhooks) {
    if (!usedWebhooks.has(webhook.endpointId) || webhook.status === 'ok' || webhook.status === 'unknown') continue;
    problems.push({
      key: `webhook:${webhook.endpointId}`,
      name: webhook.description || 'Alert webhook',
      kind: 'webhook',
      ...CHANNEL[webhook.status],
    });
  }
  return problems;
}
