import type { AlertWebhookBody, CaptureProblem } from '@logbird/contracts';
import * as React from 'react';
import { formatDateTime } from '../format';
import type { EmailDefinition } from '../render';
import { plainText } from '../text';
import { Button, DetailRows, EmailLayout, Paragraph, Spacer, Title } from './components';

export type AlertMessage = Omit<AlertWebhookBody, 'type'> & {
  type: AlertWebhookBody['type'] | 'logbird.alert.rate_limited' | 'logbird.alert.channel_error';
};
export interface AlertEmailProps {
  appUrl: string;
  email: string;
  message: AlertMessage;
}
type Incident = AlertMessage['incidents'][number];

const LISTED = 5;
const CAPTURE: Record<CaptureProblem, string> = {
  warning: 'The outbox reports a warning.',
  critical: 'The outbox reports a critical problem.',
  missing: 'Unknown: no report has arrived.',
  unreadable: 'Unknown: the last report could not be read.',
  stale: 'Unknown: the last report is too old.',
  no_data: 'Unknown: the outbox holds no event, which looks the same as capture that never ran.',
};
const count = (value: number, noun: string) => `${value.toLocaleString('en-US')} ${noun}${value === 1 ? '' : 's'}`;

function reading({ rule: { kind, condition } }: AlertMessage, incident: Incident) {
  if (kind === 'capture_health') return incident.captureProblem ? CAPTURE[incident.captureProblem] : 'Unknown.';
  if (kind === 'silence') return `No matching event for ${count(incident.lastValue, 'minute')}.`;
  if (kind === 'match') return `${count(incident.lastValue, 'matching event')}.`;
  return `${count(incident.peakValue, 'matching event')} in ${count(condition.windowMinutes ?? 0, 'minute')}.`;
}

function title({ message: { type, rule, project } }: AlertEmailProps) {
  if (type === 'logbird.alert.firing') return `Alert: ${rule.name}`;
  if (type === 'logbird.alert.resolved') return `Resolved: ${rule.name}`;
  if (type === 'logbird.alert.test') return `Test alert: ${rule.name}`;
  if (type === 'logbird.alert.rate_limited') return `Alert emails are being limited in ${project.name}`;
  return `An alert cannot reach a channel: ${rule.name}`;
}

function lead({ message }: AlertEmailProps) {
  const [incident] = message.incidents;
  switch (message.type) {
    case 'logbird.alert.test':
      return 'This is a test. Nothing is wrong.';
    case 'logbird.alert.rate_limited':
      return 'This project reached its hourly limit of alert emails. Incidents are still recorded, and webhooks are still sent.';
    case 'logbird.alert.channel_error':
      return 'A webhook or every recipient of this rule is unavailable. The rule still records incidents. Review its channels.';
    case 'logbird.alert.resolved':
      if (incident?.resolvedReason === 'rule_changed') return 'Closed because the rule was changed.';
      if (incident?.resolvedReason === 'rule_disabled') return 'Closed because the rule was disabled.';
      return 'The condition is no longer met.';
    default: {
      const total = message.incidents.length + message.moreIncidents;
      if (total > 1) return `${total} groups are above the limit.`;
      return incident ? reading(message, incident) : 'The condition is met.';
    }
  }
}

function details({ message }: AlertEmailProps) {
  const listed = message.incidents.slice(0, LISTED);
  const rest = message.incidents.length - listed.length + message.moreIncidents;
  const [first] = message.incidents;
  return [
    { label: 'Project', value: message.project.name },
    { label: 'Rule', value: message.rule.name },
    ...listed.flatMap((incident) => (incident.groupKey ? [{ label: 'Group', value: incident.groupKey, hint: reading(message, incident) }] : [])),
    ...(rest ? [{ label: 'More', value: count(rest, 'other group') }] : []),
    ...(first ? [{ label: 'Opened', value: formatDateTime(new Date(first.openedAt)) }] : []),
    ...(first?.resolvedAt ? [{ label: 'Resolved', value: formatDateTime(new Date(first.resolvedAt)) }] : []),
    ...(first?.sampleEventIds.length ? [{ label: 'Events', value: first.sampleEventIds.join(', ') }] : []),
  ];
}

const action = ({ appUrl, message }: AlertEmailProps) => {
  const [incident] = message.incidents;
  return incident && message.rule.kind !== 'capture_health'
    ? { action: 'View the events', url: incident.evidenceUrl }
    : { action: 'Open the project', url: new URL(`/p/${encodeURIComponent(message.project.id)}`, appUrl).href };
};
const reason = ({ message }: AlertEmailProps) =>
  message.type === 'logbird.alert.channel_error' ? 'you manage this project.' : `you are a recipient of alerts in ${message.project.name}.`;

function AlertEmail(props: AlertEmailProps) {
  const button = action(props);
  return (
    <EmailLayout appUrl={props.appUrl} preview={lead(props)} reason={reason(props)} title={title(props)}>
      <Title>{title(props)}</Title>
      <Paragraph>{lead(props)}</Paragraph>
      <Spacer height={4} />
      <DetailRows rows={details(props)} />
      <Spacer height={24} />
      <Button href={button.url}>{button.action}</Button>
    </EmailLayout>
  );
}

export const alert: EmailDefinition<AlertEmailProps> = {
  id: 'alert',
  name: 'Alert',
  recipient: 'email',
  subject: title,
  preview: lead,
  text: (props) =>
    plainText({
      title: title(props),
      appUrl: props.appUrl,
      reason: reason(props),
      blocks: [lead(props), { details: details(props) }, action(props)],
    }),
  Component: AlertEmail,
};
