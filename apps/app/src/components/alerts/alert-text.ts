import type { AlertChannelError, AlertGroupBy, AlertIncident, AlertRule, AlertRuleKind } from '@logbird/contracts';
import { captureProblemText } from '@/lib/api/capture-health';
import { isMuted } from '@/lib/api/alerts';
import { formatNumber, pluralize } from '@/lib/format';

export const KIND_LABEL: Record<AlertRuleKind, string> = {
  match: 'An event matches',
  threshold: 'The number of events passes a limit',
  spike: 'Events spike',
  silence: 'Events stop',
  capture_health: 'An application cannot deliver events',
};

export const GROUP_LABEL: Record<AlertGroupBy, string> = {
  actor: 'actor',
  tenant: 'tenant',
  ip: 'IP address',
  target: 'record',
  source: 'source',
};

/** "30 minutes", "1 hour", "24 hours". */
export function minutesText(minutes: number): string {
  return minutes >= 60 && minutes % 60 === 0 ? pluralize(minutes / 60, 'hour') : pluralize(minutes, 'minute');
}
/** "in the last hour", "in 5 minutes": "1 hour" reads as "hour" after "the last". */
export const lastMinutesText = (minutes: number): string => `the last ${minutesText(minutes).replace(/^1 /, '')}`;

/** What makes the rule open an alert, as one phrase. */
export function conditionText(rule: AlertRule): string {
  const window = minutesText(rule.windowMinutes ?? 0);
  switch (rule.kind) {
    case 'match':
      return 'Any matching event';
    case 'threshold':
      return `${rule.comparator === '<' ? 'Fewer' : 'More'} than ${pluralize(rule.value ?? 0, 'event')} in ${window}${rule.groupBy ? ` for one ${GROUP_LABEL[rule.groupBy]}` : ''}`;
    case 'spike':
      return `At least ${formatNumber(rule.factor ?? 1)} times the usual events in ${window}`;
    case 'silence':
      return `No events for ${minutesText(rule.silenceMinutes ?? 0)}`;
    case 'capture_health':
      return `${rule.captureSeverity === 'critical' ? 'Critical delivery problem' : 'Delivery problem'} in ${rule.captureSource}`;
  }
}

/** `below`: the rule fires on too few events, so the peak says nothing. */
export function incidentText(incident: AlertIncident, below = false): string {
  const { lastValue, peakValue } = incident;
  switch (incident.rule.kind) {
    case 'match':
      return pluralize(lastValue, 'matching event');
    case 'threshold':
      return below ? `Only ${pluralize(incident.resolvedAt ? incident.openValue : lastValue, 'event')}` : `Reached ${pluralize(peakValue, 'event')}`;
    case 'spike':
      return `Reached ${pluralize(peakValue, 'event')}${incident.expectedValue === null ? '' : `, usually about ${formatNumber(Math.round(incident.expectedValue))}`}`;
    case 'silence':
      return `No events for ${minutesText(lastValue)}`;
    case 'capture_health':
      return captureProblemText(incident.captureProblem ?? 'warning', lastValue);
  }
}

const EVALUATION_ERROR: Record<NonNullable<AlertRule['evaluationError']>, string> = {
  query_invalid: 'The query no longer works. Edit the rule to fix it.',
  query_limit: 'The query takes too long to run. Edit the rule to match fewer events.',
  store_unavailable: 'Events could not be read, so the rule was not checked.',
  ingest_unavailable: 'Logbird was not receiving events, so the rule was not checked.',
};
const CHANNEL_ERROR: Record<AlertChannelError, string> = {
  webhook_disabled: 'A webhook this rule sends to is off.',
  webhook_held: 'A webhook this rule sends to is paused until its settings are reviewed.',
  webhook_scoped: 'A webhook this rule sends to is limited to one tenant or record, so it cannot receive alerts.',
  webhook_missing: 'A webhook this rule sends to was deleted.',
  no_eligible_recipients: 'None of the people this rule emails are in this workspace.',
};

export interface RuleNotice {
  key: 'disabled' | 'unchecked' | 'channel' | 'muted' | 'waiting';
  /** For the rule list. */
  label: string;
  detail: string;
  problem: boolean;
}

/** Why the rule might not alert, most important first. An open alert is listed on its own and is not repeated here. */
export function ruleNotices(rule: AlertRule, now = Date.now()): RuleNotice[] {
  if (rule.state === 'disabled') return [{ key: 'disabled', label: 'Off', detail: 'This rule is off.', problem: false }];
  const notices: RuleNotice[] = [];
  if (rule.state === 'evaluation_delayed' || rule.evaluationError)
    notices.push({
      key: 'unchecked',
      label: 'Not checked',
      detail: rule.evaluationError ? EVALUATION_ERROR[rule.evaluationError] : 'This rule has not been checked in the last few minutes.',
      problem: true,
    });
  if (rule.channelError) notices.push({ key: 'channel', label: 'Cannot send', detail: CHANNEL_ERROR[rule.channelError], problem: true });
  if (isMuted(rule, now)) notices.push({ key: 'muted', label: 'Muted', detail: 'This rule is muted and sends nothing.', problem: false });
  if (rule.state === 'unarmed')
    notices.push({ key: 'waiting', label: 'Waiting for data', detail: 'This rule starts once there is enough data to check it.', problem: false });
  return notices;
}

const NOT_SENT: Record<NonNullable<AlertIncident['suppressedReason']>, string> = {
  muted: 'Not sent because the rule was muted',
  cooldown: 'Not sent because the rule sent a message shortly before',
  rate_limited: 'Not sent because the project reached its hourly email limit',
  no_channel: 'Not sent because no recipient could receive it',
};
/** A rule without recipients is meant to send nothing. */
export const notSentText = (incident: AlertIncident, rule: Pick<AlertRule, 'channels'>): string | null =>
  incident.suppressedReason && (rule.channels.emails.length || rule.channels.webhookEndpointIds.length) ? NOT_SENT[incident.suppressedReason] : null;

/**
 * The explorer search behind an alert, from the server's console link, so it opens inside the app. Null for a delivery
 * problem, which has no events to show.
 */
export function evidenceSearch(incident: Pick<AlertIncident, 'evidenceUrl'>): { q?: string; range?: string } | null {
  if (!URL.canParse(incident.evidenceUrl)) return null;
  const url = new URL(incident.evidenceUrl);
  if (!url.pathname.endsWith('/events')) return null;
  const q = url.searchParams.get('q');
  return { q: q === null ? undefined : searchText(q), range: url.searchParams.get('range') ?? undefined };
}
/** Text that would read as JSON travels JSON-encoded, the way the router writes search values. */
function searchText(value: string): string {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'string' ? parsed : value;
  } catch {
    return value;
  }
}
