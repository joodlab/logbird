import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* Workspace usage and limits (GET /api/workspace/usage, owners only)   */
/* ------------------------------------------------------------------ */

/**
 * How much a figure can be trusted. A figure that is not known is `unknown` with a null value, never 0.
 *
 * measured  – counted exactly
 * at_least  – counted, but some may be missing: counting began inside the period, or the counter can lose a few
 *             seconds of counts when a server stops abruptly
 * estimated – derived, not counted
 * unknown   – no evidence
 */
export const USAGE_BASES = ['measured', 'at_least', 'estimated', 'unknown'] as const;
const usageFigureSchema = z
  .object({ value: z.number().int().nonnegative().nullable(), basis: z.enum(USAGE_BASES) })
  .refine((figure) => (figure.value === null) === (figure.basis === 'unknown'), 'Only an unknown figure has no value.');
export type UsageFigure = z.infer<typeof usageFigureSchema>;

/** Where a limit comes from: nowhere (unlimited), the server's default, or a limit an operator set for this workspace. */
const usageLimitSchema = z.object({
  limit: z.number().int().nonnegative().nullable().meta({ description: 'Per UTC calendar month. Null: unlimited.' }),
  remaining: z.number().int().nonnegative().nullable(),
  source: z.enum(['none', 'server', 'workspace']),
});

export const usageQuerySchema = z.object({
  month: z
    .string()
    .regex(/^\d{4}-(?:0[1-9]|1[0-2])$/, 'Use YYYY-MM.')
    .optional()
    .meta({ description: 'UTC calendar month, `YYYY-MM`. Defaults to the current one.' }),
});

export const workspaceUsageSchema = z.object({
  workspaceId: z.string(),
  period: z.object({ month: z.string(), from: z.string(), to: z.string() }).meta({ description: 'UTC calendar month; `to` is exclusive.' }),
  meteredSince: z.string().nullable().meta({ description: 'When this Logbird instance began to count. Usage before it is unknown.' }),
  events: usageFigureSchema.meta({
    description:
      'Events stored and confirmed, by the UTC day Logbird received them. A retried event counts once. Deleting a project or expiring events does not lower it.',
  }),
  unsettledEvents: z.number().int().nonnegative().meta({
    description: 'Events in flight or awaiting recovery. They count toward the limit until they are confirmed or found not stored.',
  }),
  queries: usageFigureSchema.meta({ description: 'Requests that read event data, from the console, keys and viewer tokens, including failed ones.' }),
  storage: usageFigureSchema.meta({
    description:
      "Bytes on disk now, not in the period: each project's share, by rows, of the compressed event data it shares with other projects. Leaves out indexes, rollups and backups.",
  }),
  refused: z
    .object({ events: usageFigureSchema, queries: usageFigureSchema, rateLimitedRequests: usageFigureSchema })
    .meta({ description: 'Refused by a monthly limit, and requests refused by the per-minute rate limits. A retried refusal counts again.' }),
  limits: z
    .object({ events: usageLimitSchema, queries: usageLimitSchema, resetsAt: z.string() })
    .nullable()
    .meta({ description: 'The limits in force now. Null for a past month.' }),
  rateLimits: z
    .object({ ingest: z.number().int(), read: z.number().int(), viewerRead: z.number().int() })
    .meta({ description: 'Requests per minute: per project, and for `viewerRead` per minting key and tenant.' }),
  projects: z.array(
    z.object({
      id: z.string(),
      name: z.string().nullable().meta({ description: 'Null once the project is deleted.' }),
      events: usageFigureSchema,
      storage: usageFigureSchema,
      days: z.array(z.object({ day: z.string(), events: z.number().int().nonnegative() })).meta({ description: 'UTC days with events.' }),
    }),
  ),
});
export type WorkspaceUsage = z.infer<typeof workspaceUsageSchema>;

/** `details` of 429 `quota_exceeded`. Nothing in the refused request was stored or run. */
export const quotaExceededDetailsSchema = z.object({
  metric: z.enum(['events', 'queries']),
  limit: z.number().int().nonnegative(),
  used: z.number().int().nonnegative().meta({ description: 'Counted this month, including events still in flight.' }),
  requested: z.number().int().positive(),
  resetsAt: z.string(),
});
export type QuotaExceededDetails = z.infer<typeof quotaExceededDetailsSchema>;
