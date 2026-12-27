import { z } from 'zod';

const count = z.number().int().nonnegative();
const time = z.iso.datetime({ precision: 3 });

/**
 * What a producer's outbox reports about its own delivery (`outbox.health()` in @logbird/outbox). It covers committed
 * outbox rows only. It cannot see an action the application never recorded, or an event deleted from Logbird later.
 * A consumer must treat a missing, unreadable or old report as unknown, never as `ok`, and must ignore unknown fields.
 */
export const captureHealthSchema = z.object({
  schema: z.literal('logbird.capture-health.v1'),
  source: z.string().meta({ description: 'Which outbox this is.' }),
  checkedAt: time.meta({ description: "The producer database's clock when the report was read." }),
  status: z.enum(['ok', 'warning', 'critical', 'no_data']).meta({
    description: 'The worst reason. `no_data`: the outbox holds no event, which cannot be told apart from capture that never ran.',
  }),
  reasons: z.array(
    z.object({
      code: z.enum(['events_rejected', 'delivery_refused', 'drain_stalled', 'backlog_delayed']),
      severity: z.enum(['warning', 'critical']),
      count: count.meta({ description: 'Rejected or refused events. For the two backlog reasons, all pending events.' }),
    }),
  ),
  pending: z.object({
    count: count.meta({ description: 'Committed events with no receipt.' }),
    neverAttempted: count.meta({ description: 'Never sent. Any other pending event may already be stored.' }),
    inFlight: count,
    interrupted: count.meta({ description: 'Leases that expired without a result, after a crash or a lost database connection.' }),
    awaitingReceipt: count.meta({ description: 'Logbird answered `ingest_pending`.' }),
    oldestAt: time.nullable(),
    oldestAgeSeconds: count.nullable(),
    lastAttemptAt: time.nullable(),
    failures: z.array(z.object({ code: z.string(), status: z.number().int().nullable(), count })),
  }),
  rejected: z.object({
    unresolved: count.meta({ description: 'Events Logbird refused that nobody corrected, requeued or dismissed.' }),
    oldestAt: time.nullable(),
    codes: z.array(z.object({ code: z.string(), count })),
  }),
  delivered: z.object({ lastAt: time.nullable() }),
  thresholds: z.object({ warnAfterSeconds: z.number().int().positive(), criticalAfterSeconds: z.number().int().positive() }),
});
export type CaptureHealth = z.infer<typeof captureHealthSchema>;
