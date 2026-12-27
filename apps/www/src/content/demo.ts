import type { AuditEvent } from '@logbird/embed';
import { byRepo, type Cta, SITE, type SiteState } from './site';

/**
 * Words and sample data of /product/demo: the history kit (packages/embed) reading fictional events from memory. The
 * sample follows the hospitality scenario of packages/pilots: a guest cancels, and a fee is charged afterwards and
 * refunded. Nothing here is a customer's data, and the page makes no network read.
 */

const HOTEL = { id: 'prop_dune', name: 'Dune House' };
const BOOKING = { type: 'booking', id: 'bk_1042', name: 'Booking 1042' };
const RATE = { type: 'rate_plan', id: 'rp_3', name: 'Flexible rate' };
const BOOKING_SITE = { type: 'channel', id: 'ota_a', name: 'Booking site' };
const payment = (id: string, name: string) => ({ type: 'payment', id, name });

const GUEST = { type: 'guest', id: 'gst_20', name: 'Guest', email: '' };
const PIA = { type: 'user', id: 'usr_pia', name: 'Pia Lind', email: 'pia@dune.example' };
const QUIN = { type: 'user', id: 'usr_quin', name: 'Quin Abel', email: 'quin@dune.example' };
const NIGHT_AUDIT = { type: 'system', id: 'night-audit', name: 'Night audit', email: '' };

const api = { type: 'api', id: 'booking-api', name: 'Booking API', jobId: '', attempt: 0 };
const worker = (id: string, name: string, attempt: number) => ({ type: 'worker', id, name, jobId: '', attempt });

interface Step {
  id: string;
  action: string;
  description: string;
  outcome?: string;
  actor: NonNullable<AuditEvent['actor']>;
  executor: NonNullable<AuditEvent['executor']>;
  targets: AuditEvent['targets'];
  changes?: AuditEvent['changes'];
  operationId: string;
  parentEventId?: string;
}

/** One a minute, oldest first. */
const STEPS: Step[] = [
  {
    id: 'evt_cancelled',
    action: 'booking.cancelled',
    description: 'Guest cancelled the booking',
    actor: GUEST,
    executor: api,
    targets: [BOOKING],
    changes: [{ field: 'status', before: 'confirmed', after: 'cancelled', beforeKind: 'string', afterKind: 'string' }],
    operationId: 'op_cancel',
  },
  {
    id: 'evt_refund_failed',
    action: 'payment.refund',
    description: 'Refunding the booking failed',
    outcome: 'failure',
    actor: GUEST,
    executor: worker('refunds', 'Refunds worker', 1),
    targets: [BOOKING, payment('pay_77', 'Booking payment')],
    operationId: 'op_cancel',
    parentEventId: 'evt_cancelled',
  },
  {
    id: 'evt_refunded',
    action: 'payment.refund',
    description: 'The booking was refunded',
    actor: GUEST,
    executor: worker('refunds', 'Refunds worker', 2),
    targets: [BOOKING, payment('pay_77', 'Booking payment')],
    operationId: 'op_cancel',
    parentEventId: 'evt_cancelled',
  },
  {
    id: 'evt_release_failed',
    action: 'channel.availability.push',
    description: 'Releasing the room on a booking site failed',
    outcome: 'failure',
    actor: GUEST,
    executor: worker('channel-sync', 'Booking site sync', 1),
    targets: [BOOKING, BOOKING_SITE],
    operationId: 'op_cancel',
    parentEventId: 'evt_cancelled',
  },
  {
    id: 'evt_released',
    action: 'channel.availability.push',
    description: 'The room was released on a booking site',
    actor: GUEST,
    executor: worker('channel-sync', 'Booking site sync', 2),
    targets: [BOOKING, BOOKING_SITE],
    operationId: 'op_cancel',
    parentEventId: 'evt_cancelled',
  },
  {
    id: 'evt_rate_denied',
    action: 'rate.override',
    description: 'Pia Lind was refused a rate change',
    outcome: 'denied',
    actor: PIA,
    executor: api,
    targets: [RATE],
    operationId: 'op_rate_denied',
  },
  {
    id: 'evt_rate_changed',
    action: 'rate.override',
    description: 'Quin Abel changed a rate',
    actor: QUIN,
    executor: api,
    targets: [RATE],
    changes: [{ field: 'nightlyRate', before: '120.00', after: '95.00', beforeKind: 'string', afterKind: 'string' }],
    operationId: 'op_rate_changed',
  },
  {
    id: 'evt_fee_charged',
    action: 'booking.no_show_fee.charged',
    description: 'Night audit charged a no-show fee',
    actor: NIGHT_AUDIT,
    executor: worker('night-audit', 'Night audit job', 1),
    targets: [BOOKING, payment('pay_78', 'No-show fee')],
    operationId: 'op_fee',
  },
  {
    id: 'evt_fee_refunded',
    action: 'payment.refund',
    description: 'Quin Abel refunded the no-show fee',
    actor: QUIN,
    executor: worker('refunds', 'Refunds worker', 1),
    targets: [BOOKING, payment('pay_78', 'No-show fee')],
    operationId: 'op_fee',
    parentEventId: 'evt_fee_charged',
  },
];

const MINUTE = 60_000;
/** The sample is dated shortly before `now`, so every period of the activity view holds it. */
export function demoEvents(now: number): AuditEvent[] {
  const first = Math.floor(now / (60 * MINUTE)) * 60 * MINUTE - 20 * 60 * MINUTE;
  return STEPS.map((step, index) => {
    const timestamp = new Date(first + index * MINUTE).toISOString();
    return {
      id: step.id,
      projectId: 'prj_demo',
      timestamp,
      receivedAt: timestamp,
      environment: 'production',
      action: step.action,
      category: step.action.slice(0, step.action.indexOf('.')),
      outcome: step.outcome ?? 'success',
      severity: 'info',
      description: step.description,
      actor: step.actor,
      impersonator: null,
      executor: step.executor,
      tenant: HOTEL,
      source: null,
      targets: step.targets,
      changes: step.changes ?? [],
      context: { operationId: step.operationId, parentEventId: step.parentEventId ?? '', requestId: '', traceId: '', ip: '', userAgent: '' },
      attributes: {},
      conformance: 100,
      schemaVersion: '1',
      sdk: '',
    };
  });
}

/** What the fictional reader may see: one customer account, as a viewer token would limit it. */
export const demoScope = { tenantId: HOTEL.id };

const sample = `import { createViewerClient, tokenFromUrl } from '@logbird/embed';
import { LogbirdHistory } from '@logbird/embed/react';

// Your server creates a short-lived viewer token for the signed-in customer account.
const client = createViewerClient({
  endpoint: 'https://audit.example.com',
  getToken: tokenFromUrl('/history-token'),
});

export const BookingHistory = ({ id }: { id: string }) => (
  <LogbirdHistory client={client} view={{ kind: 'record', record: { type: 'booking', id } }} />
);`;

export function demoContent(site: SiteState) {
  const repository = site.githubUrl?.replace(/\/+$/, '');
  return {
    meta: {
      title: 'Demo',
      description:
        'Try the Logbird history component on sample data: open events, follow related events and filter activity. Nothing is sent or stored.',
    },
    title: 'A guest was charged after cancelling',
    sampleLabel: 'Sample data',
    /** The two starting views. Opening a person, a record or related events inside the history leads to the others. */
    views: { record: BOOKING.name, activity: 'All activity' },
    viewsLabel: 'View',
    /** Leaves a view opened from inside the history. */
    back: 'Back',
    record: BOOKING,
    /** Your own words for recorded values, as a product passes them to the kit (`labels`). */
    recordTypes: { booking: 'Booking', payment: 'Payment', channel: 'Booking site', rate_plan: 'Rate' } as Record<string, string>,
    fields: { status: 'Status', nightlyRate: 'Nightly rate' } as Record<string, string>,
    categories: [
      { label: 'Bookings', actions: ['booking.*', 'channel.*'] },
      { label: 'Payments', actions: ['payment.*'] },
      { label: 'Rates', actions: ['rate.*'] },
    ],
    noScript: 'The demo needs JavaScript.',
    embed: {
      title: 'Add this history to your product',
      body: 'This page reads nine sample events from memory. In your product, the same component reads Logbird in the browser with a viewer token that your server creates for the signed-in customer account.',
      codeTitle: 'React',
      code: sample,
      limit: byRepo(site, {
        public: '`@logbird/embed` is not in a published release yet. Build it from a checkout of the repository.',
        private: '`@logbird/embed` is not in a published release yet.',
      }),
      guide: repository ? { label: 'Read the embed guide', href: `${repository}/tree/master/packages/embed#readme` } : undefined,
      readApi: { label: 'Read history from your backend', to: '/developers', hash: 'read-api' } satisfies Cta,
    },
  };
}

export const demo = demoContent(SITE);
