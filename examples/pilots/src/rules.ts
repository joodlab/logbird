import { changesBetween } from '@logbird/sdk';
import type { HostEvent, HostRecord, PilotHost } from './host';

/** Who is acting, where, and the id its event gets. */
export interface Command {
  eventId: string;
  tenant: string;
  actor: string;
}

const base = ({ eventId, tenant, actor }: Command) => ({
  id: eventId,
  environment: 'pilot',
  actor: { type: 'user', id: actor },
  executor: { type: 'api', id: 'api' },
  tenant: { id: tenant },
  context: { operationId: eventId },
});

/** CMS: an unchanged save records nothing. */
export function saveWebsite(host: PilotHost, command: Command, id: string, next: HostRecord): boolean {
  return host.transact((tx) => {
    const changes = changesBetween(tx.get('website', command.tenant, id), next, { only: ['name', 'cancellationHours'] });
    if (!changes.length) return false;
    tx.put('website', command.tenant, id, next);
    tx.record({ ...base(command), action: 'website.settings.updated', outcome: 'success', targets: [{ type: 'website', id }], changes });
    return true;
  });
}

/** CMS: each side of a move gets its own event, so neither tenant's history crosses over. */
export function moveWebsite(host: PilotHost, command: Command, id: string, toTenant: string): void {
  host.transact((tx) => {
    const website = tx.get('website', command.tenant, id);
    if (!website) throw new Error('website_not_found');
    tx.put('website', toTenant, id, website);
    const event = { ...base(command), outcome: 'success', targets: [{ type: 'website', id }] };
    tx.record({ ...event, action: 'website.moved_out' });
    tx.record({ ...event, id: `${command.eventId}-in`, action: 'website.moved_in', tenant: { id: toTenant } });
  });
}

/** Accounting: a journal posts once however often the worker retries. The amount stays a decimal string. */
export function postJournal(host: PilotHost, command: Command, id: string, amount: string): 'posted' | 'already_posted' {
  return host.transact((tx) => {
    if (!tx.once(`journal:${command.tenant}:${id}`)) return 'already_posted';
    tx.put('journal', command.tenant, id, { status: 'posted', amount, currency: 'USD' });
    tx.record({
      ...base(command),
      action: 'journal.post',
      outcome: 'success',
      targets: [{ type: 'journal', id }],
      changes: [{ field: 'amount', before: null, after: amount }],
      metadata: { evidence: { amount, currency: 'USD' } },
    });
    return 'posted';
  });
}

/** Logbird indexes at most 64 targets per event, and the campaign itself takes one. */
const RECIPIENTS_PER_EVENT = 63;

/** CRM: only recorded consent allows a send. A large campaign becomes several events in one operation. */
export function sendCampaign(host: PilotHost, command: Command, campaign: string, contacts: string[]): { included: string[]; blocked: string[] } {
  return host.transact((tx) => {
    const included = contacts.filter((id) => tx.get('contact', command.tenant, id)?.marketingConsent === true);
    for (let start = 0; start < included.length; start += RECIPIENTS_PER_EVENT) {
      const part = start / RECIPIENTS_PER_EVENT + 1;
      const recipients = included.slice(start, start + RECIPIENTS_PER_EVENT);
      tx.record({
        ...base(command),
        id: `${command.eventId}-${part}`,
        action: 'campaign.send',
        outcome: 'success',
        targets: [{ type: 'campaign', id: campaign }, ...recipients.map((id) => ({ type: 'contact', id }))],
        metadata: { evidence: { part, recipients: recipients.length, recipientsInTotal: included.length } },
      });
    }
    return { included, blocked: contacts.filter((id) => !included.includes(id)) };
  });
}

/** AI: the person who asked cannot approve. */
export function decideApproval(host: PilotHost, command: Command, id: string): 'granted' | 'self_approval' {
  return host.transact((tx) => {
    const approval = tx.get('approval', command.tenant, id);
    if (approval?.status !== 'pending') throw new Error('approval_not_pending');
    const granted = approval.requestedBy !== command.actor;
    if (granted) tx.put('approval', command.tenant, id, { ...approval, status: 'granted' });
    tx.record({
      ...base(command),
      action: 'agent.approval.decided',
      outcome: granted ? 'success' : 'denied',
      targets: [{ type: 'approval', id }],
      metadata: { evidence: granted ? { amount: approval.amount, currency: 'USD' } : { reasonCode: 'self_approval' } },
    });
    return granted ? 'granted' : 'self_approval';
  });
}

export type RefundDecision = 'started' | 'not_approved' | 'approval_expired' | 'amount_changed' | 'approval_used';

/** AI: one granted approval covers one refund, of the approved amount, before it expires. */
export function refundWithApproval(host: PilotHost, command: Command, id: string, amount: string, now: Date): RefundDecision {
  return host.transact((tx) => {
    const approval = tx.get('approval', command.tenant, id);
    let decision: RefundDecision = 'started';
    if (approval?.status !== 'granted') decision = 'not_approved';
    else if (Date.parse(String(approval.expiresAt)) <= now.getTime()) decision = 'approval_expired';
    else if (approval.amount !== amount) decision = 'amount_changed';
    else if (!tx.once(`refund:${command.tenant}:${id}`)) decision = 'approval_used';
    tx.record({
      ...base(command),
      action: 'payment.refund',
      outcome: decision === 'started' ? 'success' : 'denied',
      targets: [{ type: 'approval', id }],
      metadata: { evidence: decision === 'started' ? { amount, currency: 'USD' } : { reasonCode: decision } },
    });
    return decision;
  });
}

/** Hospitality: the calendar date at a property, whatever the server's own zone is. */
export const propertyDate = (now: Date, timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

export type FeeDecision = 'charged' | 'already_charged' | 'not_due' | 'not_confirmed' | 'status_unavailable';

/** Hospitality: reads the booking again inside the charging transaction. Without a status it does not charge. */
export function chargeNoShowFee(host: PilotHost, command: Command, booking: string, now: Date): FeeDecision {
  return host.transact((tx) => {
    const current = tx.get('booking', command.tenant, booking);
    const property = tx.get('property', command.tenant, command.tenant);
    if (!current?.status || !property) return 'status_unavailable';
    if (propertyDate(now, String(property.timeZone)) <= String(current.arrival)) return 'not_due';
    const event: HostEvent = {
      ...base(command),
      occurredAt: now.toISOString(),
      action: 'booking.no_show_fee.charged',
      outcome: 'success',
      targets: [{ type: 'booking', id: booking }],
      metadata: { evidence: { statusRead: current.status, statusReadAt: now.toISOString() } },
    };
    if (current.status !== 'confirmed') {
      tx.record({ ...event, action: 'booking.no_show_fee.skipped' });
      return 'not_confirmed';
    }
    if (!tx.once(`no-show-fee:${command.tenant}:${booking}`)) return 'already_charged';
    tx.record(event);
    return 'charged';
  });
}

/** Hospitality: the channel's own message id becomes the event id, so a repeated delivery is the same event. */
export const channelMessageEvent = (tenant: string, messageId: string, occurredAt: string, booking: string): HostEvent => ({
  id: `channel-${tenant}-${messageId}`,
  occurredAt,
  environment: 'pilot',
  action: 'channel.message.received',
  outcome: 'success',
  actor: { type: 'system', id: 'channel' },
  executor: { type: 'webhook', id: 'webhook' },
  tenant: { id: tenant },
  targets: [{ type: 'booking', id: booking }],
  context: { operationId: `channel-${tenant}-${messageId}` },
});
