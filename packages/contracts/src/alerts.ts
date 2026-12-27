import { z } from 'zod';
import { captureHealthSchema } from './capture-health';

/**
 * Alerts (#139): per-project rules the worker evaluates every minute, incidents with acknowledgement, and their delivery.
 *
 * - `match`: at least one new event matching `q` arrived. Resolves after `quietMinutes` without a new match.
 * - `threshold`: the count of matching events that arrived in the last `windowMinutes` is `>` / `<` `value`, optionally
 *   per `groupBy` value. Resolves after 2 evaluations in a row back within bounds.
 * - `spike`: the count in the last `windowMinutes` is at least `minCount` and at least `factor` times what the preceding
 *   `baselineMinutes` predict for a window of that length. Resolves like `threshold`.
 * - `silence`: no event matching `q` (empty = any event) arrived for `silenceMinutes`. Resolves on the next match.
 * - `capture_health`: the last report of a producer's outbox (`logbird.capture-health.v1`) is at or above
 *   `captureSeverity`, or its state is unknown: missing, unreadable, older than `staleMinutes`, or `no_data`. Only a
 *   fresh, readable report below that severity resolves it.
 *
 * Windows use arrival time and end where every accepted event is known to be stored. Events that occurred more than 24
 * hours before they arrived never count, so imports do not trigger alerts.
 */
export const ALERT_RULE_KINDS = ['match', 'threshold', 'spike', 'silence', 'capture_health'] as const;
export const alertRuleKindSchema = z.enum(ALERT_RULE_KINDS);
export type AlertRuleKind = z.infer<typeof alertRuleKindSchema>;

/** One field per grouped threshold (`groupBy`); each group has its own incident. */
export const ALERT_GROUP_BY = ['actor', 'tenant', 'ip', 'target', 'source'] as const;
export const alertGroupBySchema = z.enum(ALERT_GROUP_BY);
export type AlertGroupBy = z.infer<typeof alertGroupBySchema>;

export const DEFAULT_ALERT_RULES_PER_PROJECT = 20;
export const MAX_ALERT_GROUPS = 50;
export const MAX_ALERT_MESSAGE_INCIDENTS = 20;
export const DEFAULT_CAPTURE_STALE_MINUTES = 15;
export const MAX_CAPTURE_SOURCES = 20;

export const alertStateSchema = z.enum(['ok', 'firing', 'unarmed', 'evaluation_delayed', 'disabled']).meta({
  description:
    '`firing`: an incident is open. `unarmed`: the rule does not have what it needs to decide yet (a first event, enough ' +
    'history, a first report, or enough observed time after an outage). `evaluation_delayed`: evaluation is behind or ' +
    'failing, so the condition is unknown. `ok`: evaluated recently and not firing. `disabled`: not evaluated.',
});
export type AlertState = z.infer<typeof alertStateSchema>;

/** Why a rule cannot reach one of its channels (it keeps evaluating and recording incidents). */
export const alertChannelErrorSchema = z.enum(['webhook_disabled', 'webhook_held', 'webhook_scoped', 'webhook_missing', 'no_eligible_recipients']);
export type AlertChannelError = z.infer<typeof alertChannelErrorSchema>;

/** PostgreSQL text cannot hold NUL. */
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !value.includes('\0'), 'Must not contain NUL.');

export const alertChannelsSchema = z
  .object({
    emails: z.array(z.string().min(1)).max(50).default([]).describe('User ids of workspace members. Membership is checked again at send time.'),
    webhookEndpointIds: z
      .array(z.string().min(1))
      .max(10)
      .default([])
      .describe(
        'Webhook endpoints of this project. An endpoint restricted to a tenant or target is refused: it feeds that tenant’s own ' +
          'system, and a project-wide alert would reveal other tenants’ activity.',
      ),
  })
  .strict();
export type AlertChannels = z.infer<typeof alertChannelsSchema>;

/** The `source` of a capture-health report. */
export const captureSourceSchema = text(200).min(1);

const minutes = (max = 1440) => z.number().int().min(1).max(max);
const conditionFields = {
  windowMinutes: minutes().describe('`threshold` and `spike` (at most 360 for `spike`).'),
  comparator: z.enum(['>', '<']).describe('`threshold`.'),
  value: z.number().int().min(0).max(1_000_000_000).describe('`threshold`: the count the window is compared with.'),
  groupBy: alertGroupBySchema
    .nullable()
    .describe(`\`threshold\` with \`>\`: count per value of this field, at most ${MAX_ALERT_GROUPS} firing at once.`),
  baselineMinutes: z.number().int().min(10).max(1440).describe('`spike`, default 1440. At least twice windowMinutes.'),
  factor: z.number().min(1.1).max(1000).describe('`spike`, default 3.'),
  minCount: z.number().int().min(1).max(1_000_000_000).describe('`spike`, default 10: smaller counts never fire.'),
  silenceMinutes: minutes().describe('`silence`.'),
  silenceArm: z
    .enum(['first_event', 'now'])
    .describe('`silence`: `first_event` (default) waits for a first matching event; `now` counts from the time the rule is saved.'),
  quietMinutes: minutes().describe('`match`, default 15: minutes without a new match before it resolves.'),
  captureSource: captureSourceSchema.describe('`capture_health`: the `source` the reports carry.'),
  captureSeverity: z.enum(['warning', 'critical']).describe('`capture_health`, default `warning`.'),
  staleMinutes: z
    .number()
    .int()
    .min(2)
    .max(1440)
    .describe(`\`capture_health\`, default ${DEFAULT_CAPTURE_STALE_MINUTES}: an older report is unknown.`),
};
type ConditionField = keyof typeof conditionFields;
const CONDITION_FIELDS = Object.keys(conditionFields) as ConditionField[];
export const alertConditionSchema = z.object(conditionFields).partial();
export type AlertCondition = z.infer<typeof alertConditionSchema>;

const KINDS: Record<AlertRuleKind, { required: ConditionField[]; defaults: AlertCondition }> = {
  match: { required: [], defaults: { quietMinutes: 15 } },
  threshold: { required: ['windowMinutes', 'comparator', 'value'], defaults: { groupBy: null } },
  spike: { required: ['windowMinutes'], defaults: { baselineMinutes: 1440, factor: 3, minCount: 10 } },
  silence: { required: ['silenceMinutes'], defaults: { silenceArm: 'first_event' } },
  capture_health: { required: ['captureSource'], defaults: { captureSeverity: 'warning', staleMinutes: DEFAULT_CAPTURE_STALE_MINUTES } },
};

const commonFields = {
  name: text(120).trim().min(1),
  description: text(500).nullable(),
  q: text(4096).describe(
    'Logbird query language, with the rules of webhook filters: RE2 regexes, and `now` is each event’s arrival time. Empty = any event.',
  ),
  cooldownMinutes: z.number().int().min(0).max(1440).describe('At most one firing message per rule and group in this time.'),
  channels: alertChannelsSchema,
  enabled: z.boolean(),
};

function checkCondition(input: AlertCondition & { kind: AlertRuleKind; q?: string }, ctx: z.RefinementCtx) {
  const { required, defaults } = KINDS[input.kind];
  const issue = (field: string, message: string) => ctx.addIssue({ code: 'custom', path: [field], message });
  for (const field of CONDITION_FIELDS) {
    const value = input[field];
    if (value === undefined || value === null) {
      if (required.includes(field)) issue(field, `${input.kind} rules need ${field}.`);
    } else if (!required.includes(field) && !(field in defaults)) issue(field, `${field} does not apply to ${input.kind} rules.`);
  }
  if (input.kind === 'capture_health' && input.q) issue('q', 'capture_health rules read reports, not events.');
  if (input.groupBy && input.comparator === '<') issue('groupBy', 'A group without events cannot be seen, so groupBy needs the > comparator.');
  if (input.kind === 'spike' && input.windowMinutes) {
    if (input.windowMinutes > 360) issue('windowMinutes', 'spike windows are at most 360 minutes.');
    if ((input.baselineMinutes ?? 1440) < 2 * input.windowMinutes) issue('baselineMinutes', 'baselineMinutes must be at least twice windowMinutes.');
  }
}

/** The fields of this kind only, with its defaults. Stored as the rule's condition. */
export function alertCondition(kind: AlertRuleKind, input: AlertCondition): AlertCondition {
  const { required, defaults } = KINDS[kind];
  const own = CONDITION_FIELDS.filter((field) => required.includes(field) || field in defaults);
  return { ...defaults, ...Object.fromEntries(own.flatMap((field) => (input[field] === undefined ? [] : [[field, input[field]]]))) };
}

export const createAlertRuleSchema = z
  .object({
    ...alertConditionSchema.shape,
    kind: alertRuleKindSchema,
    name: commonFields.name,
    description: commonFields.description.optional(),
    q: commonFields.q.default(''),
    cooldownMinutes: commonFields.cooldownMinutes.default(15),
    channels: commonFields.channels.default({ emails: [], webhookEndpointIds: [] }),
    enabled: commonFields.enabled.default(true),
  })
  .strict()
  .superRefine(checkCondition);
export type CreateAlertRule = z.infer<typeof createAlertRuleSchema>;

/** `kind` cannot change. The merged rule is validated like a new one. */
export const updateAlertRuleSchema = z
  .object({
    ...alertConditionSchema.shape,
    ...z.object(commonFields).partial().shape,
    muted: z.boolean().optional().describe('While muted the rule is evaluated and records incidents, but sends nothing. Unmuting replays nothing.'),
    mutedUntil: z.iso.datetime().nullable().optional().describe('Snooze until this time; null clears it.'),
  })
  .strict()
  .refine((input) => Object.keys(input).length > 0, 'Provide at least one field.');
export type UpdateAlertRule = z.infer<typeof updateAlertRuleSchema>;

const time = z.iso.datetime();
const person = z.object({ id: z.string(), name: z.string() });
const nullableCondition = Object.fromEntries(CONDITION_FIELDS.map((field) => [field, conditionFields[field].nullable()])) as {
  [K in ConditionField]: z.ZodNullable<(typeof conditionFields)[K]>;
};

export const alertRuleSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: alertRuleKindSchema,
  ...commonFields,
  ...nullableCondition,
  muted: z.boolean(),
  mutedUntil: time.nullable(),
  state: alertStateSchema,
  firingGroups: z.number().int().describe('Open incidents: up to one per group, else 0 or 1.'),
  evaluationError: z
    .enum(['query_invalid', 'query_limit', 'store_unavailable', 'ingest_unavailable'])
    .nullable()
    .describe('Why the last evaluation could not decide. `ingest_unavailable`: no API server was accepting events.'),
  channelError: alertChannelErrorSchema.nullable(),
  lastEvaluatedAt: time.nullable(),
  evaluatedThrough: time.nullable().describe('Events that arrived before this time were taken into account.'),
  createdAt: time,
  updatedAt: time,
  createdBy: person.nullable(),
});
export type AlertRule = z.infer<typeof alertRuleSchema>;
export const alertRuleListSchema = z.object({ data: z.array(alertRuleSchema) });

export const captureUnknownReasonSchema = z.enum(['missing', 'unreadable', 'stale', 'no_data']);
export const captureProblemSchema = z.enum(['warning', 'critical', ...captureUnknownReasonSchema.options]);
export type CaptureProblem = z.infer<typeof captureProblemSchema>;

/** One firing period of a rule (and group). Kept 90 days after it resolves. */
export const alertIncidentSchema = z.object({
  id: z.string(),
  rule: z.object({ id: z.string(), name: z.string(), kind: alertRuleKindSchema }),
  groupKey: z.string().nullable().describe('The group value, else null. For `target` it is `type:id`.'),
  openedAt: time,
  resolvedAt: time.nullable(),
  resolvedReason: z.enum(['recovered', 'rule_changed', 'rule_disabled']).nullable(),
  openValue: z
    .number()
    .describe(
      'When it opened: matching events (match, threshold, spike), minutes without one (silence), or undelivered events in the last report (capture_health).',
    ),
  peakValue: z.number(),
  lastValue: z.number(),
  expectedValue: z.number().nullable().describe('`spike`: what the baseline predicted for the window when it opened.'),
  captureProblem: captureProblemSchema
    .nullable()
    .describe('`capture_health`: the latest problem. `missing`, `unreadable`, `stale` and `no_data` mean the state is unknown.'),
  sampleEventIds: z.array(z.string()).describe('Up to 5 matching events.'),
  evidenceUrl: z.string().describe('Console link to the events behind the incident; the project page for `capture_health`.'),
  acknowledgedAt: time.nullable(),
  acknowledgedBy: person.nullable(),
  acknowledgeNote: z.string().nullable(),
  notifiedAt: time.nullable().describe('When its firing message was queued.'),
  suppressedReason: z
    .enum(['muted', 'cooldown', 'rate_limited', 'no_channel'])
    .nullable()
    .describe('Why no firing message was queued. Except for `muted`, one is queued later if it is still firing when the reason ends.'),
});
export type AlertIncident = z.infer<typeof alertIncidentSchema>;
export const alertIncidentListSchema = z.object({ data: z.array(alertIncidentSchema), nextCursor: z.string().nullable() });
export const alertIncidentQuerySchema = z.object({
  status: z.enum(['open', 'resolved']).optional(),
  cursor: z.string().min(1).max(256).optional(),
});

/** Omit `incidentIds` to acknowledge every open incident of the rule. The first acknowledgement is kept. */
export const acknowledgeAlertSchema = z
  .object({ incidentIds: z.array(z.string().min(1)).min(1).max(100).optional(), note: text(1000).trim().min(1).optional() })
  .strict();
export const acknowledgeAlertResponseSchema = z.object({ data: z.array(alertIncidentSchema) });

export const alertPreviewQuerySchema = z.object({
  kind: z.enum(['match', 'threshold', 'spike', 'silence']),
  q: text(4096).default(''),
  windowMinutes: z.coerce.number().pipe(minutes()).default(5),
  baselineMinutes: z.coerce.number().pipe(conditionFields.baselineMinutes).default(1440),
  groupBy: alertGroupBySchema.optional(),
});
export const alertPreviewSchema = z.object({
  value: z
    .number()
    .nullable()
    .describe('Matching events in the window, or for `silence` the minutes since the last one (null = none in the last 24 hours).'),
  expected: z.number().nullable().describe('`spike`: what the baseline predicts for the window.'),
  groups: z.array(z.object({ key: z.string(), count: z.number().int() })).describe(`Largest groups first, at most ${MAX_ALERT_GROUPS}.`),
  evaluatedThrough: time,
});

export const alertTestResponseSchema = z.object({
  notificationId: z.string(),
  emails: z.number().int(),
  webhooks: z.number().int(),
  channelError: alertChannelErrorSchema.nullable(),
});

/**
 * Body of the `logbird.alert.*` webhooks (Standard Webhooks, signed with the endpoint's secret; `webhook-id` is stable
 * across retries). One message per rule per evaluation. It carries ids and counts, never event contents.
 */
export const alertWebhookBodySchema = z.object({
  type: z.enum(['logbird.alert.firing', 'logbird.alert.resolved', 'logbird.alert.test']),
  id: z.string(),
  createdAt: time,
  project: z.object({ id: z.string(), name: z.string() }),
  rule: z.object({ id: z.string(), name: z.string(), kind: alertRuleKindSchema, q: z.string(), condition: alertConditionSchema }),
  incidents: z
    .array(
      alertIncidentSchema.pick({
        id: true,
        groupKey: true,
        openedAt: true,
        resolvedAt: true,
        resolvedReason: true,
        openValue: true,
        peakValue: true,
        lastValue: true,
        captureProblem: true,
        sampleEventIds: true,
        evidenceUrl: true,
      }),
    )
    .max(MAX_ALERT_MESSAGE_INCIDENTS),
  moreIncidents: z.number().int().describe('Incidents of this message left out of the list.'),
});
export type AlertWebhookBody = z.infer<typeof alertWebhookBodySchema>;

/** `POST /v1/capture-health` (ingest key): the unchanged output of `outbox.health()`. */
export const captureHealthReceiptSchema = z.object({
  source: z.string(),
  receivedAt: time,
  accepted: z.boolean().describe('false: a newer report of this source is already stored.'),
});

export const captureSourceHealthSchema = z.object({
  source: z.string(),
  state: z.enum(['ok', 'warning', 'critical', 'unknown']),
  unknownReason: captureUnknownReasonSchema.nullable(),
  receivedAt: time.nullable(),
  checkedAt: time.nullable().describe('The producer’s clock. A report is as old as the earlier of this and receivedAt.'),
  staleMinutes: z.number().int(),
  report: captureHealthSchema.nullable().describe('The last readable report, even when it is too old to trust.'),
});
export type CaptureSourceHealth = z.infer<typeof captureSourceHealthSchema>;

const deliveryHealth = z.object({
  status: z.enum(['ok', 'delayed', 'failing', 'held', 'disabled', 'unknown']).describe('`unknown`: no recent delivery to judge by.'),
  pending: z.number().int().describe('Waiting to be sent, counted up to 1,000.'),
  overdueSince: time.nullable().describe('The earliest unsent message that is due.'),
  lastSucceededAt: time.nullable(),
});

/** Everything the alerts dashboard shows, read at one time. Members can read it, so endpoints carry no URL. */
export const alertOverviewSchema = z.object({
  checkedAt: time,
  rules: z.object({
    total: z.number().int(),
    ...Object.fromEntries(alertStateSchema.options.map((state) => [state, z.number().int()])),
    muted: z.number().int(),
    channelErrors: z.number().int(),
  } as { [K in 'total' | 'muted' | 'channelErrors' | AlertState]: z.ZodNumber }),
  incidents: z.object({
    open: z.number().int(),
    unacknowledged: z.number().int(),
    latest: z.array(alertIncidentSchema).describe('Open incidents, newest first, at most 20.'),
  }),
  capture: z.array(captureSourceHealthSchema).describe('Every source that reported or that an enabled rule expects.'),
  delivery: z.object({
    webhooks: z.array(deliveryHealth.extend({ endpointId: z.string(), description: z.string().nullable() })),
    email: deliveryHealth,
  }),
});
export type AlertOverview = z.infer<typeof alertOverviewSchema>;
