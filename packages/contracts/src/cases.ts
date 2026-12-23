import { z } from 'zod';
import { appliedRangeSchema } from './api';
import { eventSchema } from './events';
import { MAX_QUERY_BYTES_WITH_ATTRIBUTE_PREFIXES } from './query-syntax';
import { recordRefSchema, supportQuestionSchema } from './questions';

/**
 * Support cases: one investigation of one tenant in one environment, kept against a ticket. A case stores event ids,
 * never event content, so what a case shows is always read again within its scope and disappears with retention.
 */

export const CASE_LIMITS = { evidence: 100, grants: 50, title: 200, note: 2000, search: 100 } as const;

/** A ticket's own reference, such as `SUP-1042`. The shape keeps an email address or free text out of a link. */
export const ticketRefSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._#-]{0,63}$/, 'A ticket reference has only letters, digits and . _ # -')
  .meta({ example: 'SUP-1042' });
const eventId = z.string().min(1).max(256);
const revision = z.number().int().positive().meta({ description: 'The `revision` you read. 409 case_changed when the case has changed since.' });
const instant = z.iso.datetime({ offset: true });
const note = z.string().trim().max(CASE_LIMITS.note);

export const CASE_OUTCOMES = ['cause_confirmed', 'fixed', 'expected_behaviour', 'not_reproduced', 'insufficient_evidence'] as const;
/** These outcomes state something about what happened, so they must name the events that show it. */
export const OUTCOMES_NEEDING_EVIDENCE: readonly (typeof CASE_OUTCOMES)[number][] = ['cause_confirmed', 'fixed', 'expected_behaviour'];

const person = z.object({ id: z.string(), name: z.string() });
const memberRef = z.object({ memberId: z.string(), name: z.string() });

export const caseSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['open', 'resolved']),
  tenantId: z.string(),
  environment: z.string(),
  record: recordRefSchema.nullable(),
  ticketRef: z.string().nullable(),
  visibility: z.enum(['restricted', 'project']),
  assignee: memberRef.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CaseSummary = z.infer<typeof caseSummarySchema>;

export const caseHistoryEntrySchema = z.object({
  id: z.string(),
  type: z.enum(['opened', 'updated', 'assigned', 'shared', 'evidence_changed', 'resolved', 'reopened']),
  at: z.string(),
  by: person.nullable(),
  outcome: z.enum(CASE_OUTCOMES).optional(),
  evidenceIds: z.array(z.string()).optional(),
  note: z.string().optional(),
  removedIds: z.array(z.string()).optional(),
  /** What an `updated` entry changed. */
  fields: z.array(z.string()).optional(),
  assignee: memberRef.nullable().optional(),
});
export type CaseHistoryEntry = z.infer<typeof caseHistoryEntrySchema>;

export const caseDetailSchema = caseSummarySchema.extend({
  revision: z.number().int(),
  /** The console link. It holds opaque ids only, and opens only for people who can see the case. */
  url: z.string(),
  /** Built from the project's ticket link template. Null without a template or a ticket. */
  ticketUrl: z.string().nullable(),
  question: supportQuestionSchema.nullable(),
  createdBy: person.nullable(),
  evidence: z.array(z.object({ eventId: z.string(), forCustomer: z.boolean(), addedAt: z.string(), addedBy: person.nullable() })),
  grants: z.array(memberRef.extend({ access: z.enum(['view', 'edit']) })),
  history: z.array(caseHistoryEntrySchema).meta({ description: 'Append-only, oldest first. A reopened case keeps its earlier resolutions.' }),
  /** What the caller may do now. The server checks again on every request. */
  permissions: z.object({ edit: z.boolean(), manage: z.boolean() }),
});
export type CaseDetail = z.infer<typeof caseDetailSchema>;

export const createCaseSchema = z.strictObject({
  title: z.string().trim().min(1).max(CASE_LIMITS.title),
  tenantId: z.string().trim().min(1).max(250),
  environment: z.string().trim().min(1).max(64),
  record: recordRefSchema.optional(),
  ticketRef: ticketRefSchema.optional(),
  question: supportQuestionSchema.optional(),
  evidenceIds: z.array(eventId).max(CASE_LIMITS.evidence).optional(),
});
export type CreateCase = z.infer<typeof createCaseSchema>;

/** A case's tenant and environment never change: its evidence was read inside them. */
export const updateCaseSchema = z
  .strictObject({
    revision,
    title: createCaseSchema.shape.title.optional(),
    record: recordRefSchema.nullable().optional(),
    ticketRef: ticketRefSchema.nullable().optional(),
    question: supportQuestionSchema.nullable().optional(),
    assigneeMemberId: z.string().min(1).nullable().optional(),
    visibility: z.enum(['restricted', 'project']).optional(),
  })
  .refine((value) => Object.keys(value).length > 1, 'Send at least one change.');
export type UpdateCase = z.infer<typeof updateCaseSchema>;

/** Replaces the whole list of people a restricted case is shared with. */
export const shareCaseSchema = z.strictObject({
  revision,
  grants: z
    .array(z.strictObject({ memberId: z.string().min(1), access: z.enum(['view', 'edit']) }))
    .max(CASE_LIMITS.grants)
    .refine((grants) => new Set(grants.map((grant) => grant.memberId)).size === grants.length, 'Name each member once.'),
});
export type ShareCase = z.infer<typeof shareCaseSchema>;

export const updateCaseEvidenceSchema = z
  .strictObject({
    revision,
    /** Adds an event, or changes whether an added one may be described to the customer. */
    set: z
      .array(z.strictObject({ eventId, forCustomer: z.boolean().default(false) }))
      .max(CASE_LIMITS.evidence)
      .default([]),
    remove: z.array(eventId).max(CASE_LIMITS.evidence).default([]),
  })
  .refine((value) => value.set.length + value.remove.length > 0, 'Send at least one change.')
  .refine((value) => {
    const ids = [...value.set.map((entry) => entry.eventId), ...value.remove];
    return new Set(ids).size === ids.length;
  }, 'Name each event once.');
export type UpdateCaseEvidence = z.input<typeof updateCaseEvidenceSchema>;

export const resolveCaseSchema = z
  .strictObject({
    revision,
    outcome: z.enum(CASE_OUTCOMES),
    evidenceIds: z.array(eventId).max(CASE_LIMITS.evidence).default([]),
    note: note.optional(),
  })
  .refine((value) => value.evidenceIds.length > 0 || !OUTCOMES_NEEDING_EVIDENCE.includes(value.outcome), {
    message: 'This outcome needs the events that show it.',
    path: ['evidenceIds'],
  });
export type ResolveCase = z.input<typeof resolveCaseSchema>;
export const reopenCaseSchema = z.strictObject({
  revision,
  note: note.min(1),
  evidenceIds: z.array(eventId).max(CASE_LIMITS.evidence).default([]),
});
export type ReopenCase = z.input<typeof reopenCaseSchema>;

/* Reads that carry customer references use POST, so those never reach a URL, a proxy log or browser history. */

export const listCasesSchema = z.strictObject({
  status: z.enum(['open', 'resolved']).optional(),
  assignedToMe: z.boolean().optional(),
  ticketRef: ticketRefSchema.optional(),
  tenantId: createCaseSchema.shape.tenantId.optional(),
  cursor: z.string().max(64).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListCases = z.input<typeof listCasesSchema>;
export const listCasesResponseSchema = z.object({ data: z.array(caseSummarySchema), nextCursor: z.string().nullable() });

const range = { from: instant.optional(), to: instant.optional() };

/** Finds the customer behind a reference before a case exists: an email address, a booking reference, a transaction id. */
export const supportLookupSchema = z.strictObject({
  reference: z.string().trim().min(1).max(256),
  environment: createCaseSchema.shape.environment.optional(),
  ...range,
});
export type SupportLookup = z.infer<typeof supportLookupSchema>;
export const supportLookupResponseSchema = z.object({
  q: z.string(),
  range: appliedRangeSchema,
  data: z.array(
    z.object({
      tenant: z.object({ id: z.string(), name: z.string() }),
      environment: z.string(),
      matched: z.array(z.enum(['tenant', 'record', 'actor', 'operation'])),
      records: z.array(recordRefSchema),
      lastEvent: z.object({ id: z.string(), timestamp: z.string() }),
    }),
  ),
  /** Matching events without a tenant. A case needs a tenant, so these cannot start one. */
  withoutTenant: z.number().int(),
  /** False when more events matched than the lookup read. */
  complete: z.boolean(),
});
export type SupportLookupResponse = z.infer<typeof supportLookupResponseSchema>;

export const caseSearchSchema = z
  .strictObject({
    question: supportQuestionSchema.optional(),
    /** An edited query. It runs inside the case's tenant and environment and cannot widen them. */
    q: z.string().min(1).max(MAX_QUERY_BYTES_WITH_ATTRIBUTE_PREFIXES).optional(),
    ...range,
    order: z.enum(['asc', 'desc']).default('desc'),
    limit: z.number().int().min(1).max(CASE_LIMITS.search).default(50),
    cursor: z.string().max(2048).optional(),
  })
  .refine((value) => (value.question === undefined) !== (value.q === undefined), 'Send a question or a query, not both.')
  .refine((value) => !value.cursor || (value.from && value.to), 'Send the first page’s range with a cursor.');
export type CaseSearch = z.input<typeof caseSearchSchema>;
export const caseSearchResponseSchema = z.object({
  question: supportQuestionSchema.nullable(),
  /** The query that found `data`, inside `scope`. Edit it and send it back as `q`. */
  q: z.string(),
  /** The first step of a two-step question. */
  firstStep: z.object({ q: z.string(), operations: z.number().int(), complete: z.boolean() }).nullable(),
  scope: z.object({ tenantId: z.string(), environment: z.string() }),
  range: appliedRangeSchema,
  data: z.array(eventSchema),
  nextCursor: z.string().nullable(),
  total: z.number().int(),
  totalExact: z.boolean(),
  /**
   * Which events of this page hold one change that meets the whole question: field, values and record together.
   * `undecided`: a hidden value, an unstated record or a cut list leaves it open. An event in neither list does not meet
   * it. Null when every event the query finds does, and for an edited query, which is not checked.
   */
  matches: z.object({ yes: z.array(z.string()), undecided: z.array(z.string()) }).nullable(),
  limits: z.array(z.string()),
});
export type CaseSearchResponse = z.infer<typeof caseSearchResponseSchema>;

/* ---- What evidence leaves open ---- */

export const CASE_GAPS = {
  no_evidence: 'No evidence has been added to this case.',
  evidence_unavailable: 'Not stored any more, or outside this case.',
  record_not_stated: 'The event does not settle which record a change belongs to.',
  other_record: 'The event also changed another record. Those changes are left out.',
  commit_not_stated: 'No commit statement: recorded, but not confirmed that it took effect.',
  conflicting_statements: 'Statements about a change contradict each other, so none of them is used.',
  conflicting_values: 'Two committed changes of one field do not agree on its values.',
  statement_refused: 'A commit statement could not be used, for example because it names a record the event does not.',
  value_hidden: 'A value was hidden before it reached Logbird.',
  changes_cut: 'The event had more changes than Logbird indexes.',
  cause_not_stated: 'The event names no cause.',
  cause_not_in_case: 'The event names a cause that is not part of this case’s evidence.',
} as const;
export const caseGapSchema = z.object({
  code: z.enum(Object.keys(CASE_GAPS) as [keyof typeof CASE_GAPS]),
  text: z.string(),
  eventIds: z.array(z.string()),
});
export type CaseGap = z.infer<typeof caseGapSchema>;

/* ---- Related evidence ---- */

/** `conflicting`: the statements about a change cannot all be true, so it is never settled. */
export const SETTLEMENTS = ['committed', 'not_committed', 'rolled_back', 'unknown', 'conflicting'] as const;
export const relatedEvidenceSchema = z.strictObject({ eventId });
export const relatedEvidenceResponseSchema = z.object({
  eventId: z.string(),
  events: z.array(eventSchema),
  /** Causes that events state through `context.parentEventId`, nearest first. */
  causes: z.array(z.string()),
  causesEnd: z.enum(['no_parent_stated', 'parent_unavailable', 'parent_not_read', 'cycle']),
  effects: z.array(z.object({ eventId: z.string(), causedBy: z.string(), depth: z.number().int() })),
  records: z.array(
    z.object({
      record: recordRefSchema,
      links: z.array(
        z.object({
          eventId: z.string(),
          /** `same_operation` is related work, not an effect. */
          relation: z.enum(['itself', 'caused', 'same_operation']),
          effect: z.enum([...SETTLEMENTS, 'named']),
        }),
      ),
    }),
  ),
  /** Every attempt found of the event's own job. Null when the event names no job. */
  retry: z
    .object({
      jobId: z.string(),
      executorId: z.string(),
      attempts: z.array(z.object({ eventId: z.string(), attempt: z.number().int(), timestamp: z.string(), action: z.string(), outcome: z.string() })),
      /** Attempt numbers between the lowest and the highest found that no event names. */
      missing: z.array(z.number().int()),
    })
    .nullable(),
  /** The window searched for effects, operations and attempts. Stated causes are read by id, whatever their time. */
  range: appliedRangeSchema,
  /** What the events themselves leave open, whatever was read. */
  gaps: z.array(caseGapSchema),
  /** False when a limit or a failed read may have left something out. `reasons` says why. */
  complete: z.boolean(),
  reasons: z.array(z.string()),
});
export type RelatedEvidenceResponse = z.infer<typeof relatedEvidenceResponseSchema>;

/* ---- Summaries ---- */

/** `withheld`: the change may belong to a record that is not the case's, so its value is not shown. */
const side = z.object({ state: z.enum(['value', 'not_set', 'hidden', 'not_stated', 'withheld']), text: z.string().optional() });

/** For the team. It is read live and names the event behind every line. */
export const internalSummarySchema = z.object({
  audience: z.literal('internal'),
  generatedAt: z.string(),
  facts: z.array(
    z.object({
      eventId: z.string(),
      at: z.string(),
      receivedAt: z.string(),
      action: z.string(),
      outcome: z.string(),
      actor: z.object({ type: z.string(), id: z.string(), name: z.string() }).nullable(),
      onBehalfBy: person.nullable(),
      executor: z.object({ type: z.string(), id: z.string(), jobId: z.string(), attempt: z.number() }).nullable(),
      records: z.array(recordRefSchema),
      /** Only the changes that belong, or may belong, to the case's record. `gaps` names the events with others. */
      changes: z.array(
        z.object({
          field: z.string(),
          before: side,
          after: side,
          /** The record this change belongs to. Null when the event does not settle which. */
          record: recordRefSchema.nullable(),
          settlement: z.enum(SETTLEMENTS),
        }),
      ),
      /** What the application says became of these changes. Never derived from `outcome`. `mixed`: see each change. */
      settlement: z.enum([...SETTLEMENTS, 'mixed']),
      operationId: z.string().nullable(),
      causedBy: z.string().nullable(),
    }),
  ),
  gaps: z.array(caseGapSchema),
  history: z.object({ retentionDays: z.number().int(), oldestEventAt: z.string().nullable() }),
});
export type InternalSummary = z.infer<typeof internalSummarySchema>;

export const CUSTOMER_GAPS = {
  not_confirmed: 'Some of this was recorded, but we have not confirmed that it took effect.',
  several_records: 'These entries are about more than one item.',
  values_left_out: 'Some details are left out because we cannot state them with certainty.',
  not_described: 'Our records hold other activity that this summary does not describe.',
  unavailable: 'Some earlier records are no longer available.',
  no_cause: 'This summary lists what was recorded. It does not say what caused it.',
  nothing_to_describe: 'There is nothing we can describe here yet.',
} as const;
export const WITHHELD_REASONS = ['not_selected', 'action_not_allowed', 'unavailable', 'other_record', 'record_not_stated'] as const;
export const VALUE_WITHHELD_REASONS = [
  'other_record',
  'record_not_stated',
  'several_records',
  'not_confirmed',
  'conflicting',
  'changes_cut',
  'value_hidden',
  'not_stated',
  'value_not_allowed',
] as const;

/**
 * `customer` is the only part meant for a customer. All its words come from Logbird or from the labels an administrator
 * wrote; it holds no id, name, description, note or other text from an event. `review` is for staff.
 */
export const customerSummarySchema = z.object({
  audience: z.literal('customer'),
  generatedAt: z.string(),
  customer: z.object({
    facts: z.array(
      z.object({
        at: z.string(),
        label: z.string(),
        /** `partly_confirmed`: the event holds other changes that are not confirmed. */
        status: z.enum(['confirmed', 'partly_confirmed', 'recorded', 'did_not_happen', 'failed']),
        statusText: z.string(),
        /** Only confirmed changes of the case's record, one entry per change. */
        changes: z.array(z.object({ label: z.string(), before: z.string().nullable(), after: z.string().nullable() })),
      }),
    ),
    gaps: z.array(z.object({ code: z.enum(Object.keys(CUSTOMER_GAPS) as [keyof typeof CUSTOMER_GAPS]), text: z.string() })),
    text: z.string().meta({ description: 'The same facts and gaps as plain text (times in UTC), to paste into a reply.' }),
  }),
  review: z.object({
    included: z.array(z.string()),
    withheld: z.array(z.object({ eventId: z.string(), reason: z.enum(WITHHELD_REASONS) })),
    /** Fields of included events whose value was left out, for staff to check. */
    valuesWithheld: z.array(z.object({ eventId: z.string(), field: z.string(), reason: z.enum(VALUE_WITHHELD_REASONS) })),
  }),
});
export type CustomerSummary = z.infer<typeof customerSummarySchema>;

/* ---- Project settings ---- */

const label = z.string().trim().min(1).max(120);
export const customerPolicySchema = z.strictObject({
  actions: z
    .array(
      z.strictObject({
        action: z.string().trim().min(1).max(200),
        label,
        fields: z
          .array(
            z.strictObject({
              field: z.string().trim().min(1).max(256),
              label,
              /**
               * `number` shows numbers as they are. Otherwise only the listed values show, in your words, so text from
               * an event never reaches a customer.
               */
              show: z.union([z.literal('number'), z.record(z.string().min(1).max(256), label)]),
            }),
          )
          .max(50)
          .default([]),
      }),
    )
    .max(200)
    .refine((actions) => new Set(actions.map((entry) => entry.action)).size === actions.length, 'Name each action once.'),
});
export type CustomerPolicy = z.infer<typeof customerPolicySchema>;

/** An `https` address with `{ticket}` once, after the host. */
export const ticketUrlTemplateSchema = z
  .string()
  .max(500)
  .refine((value) => {
    if (value.split('{ticket}').length !== 2) return false;
    try {
      const url = new URL(value.replace('{ticket}', 'TICKET'));
      return url.protocol === 'https:' && !url.username && !url.password && `${url.pathname}${url.search}${url.hash}`.includes('TICKET');
    } catch {
      return false;
    }
  }, 'Use an https address with {ticket} once, after the host.')
  .meta({ example: 'https://support.example.com/tickets/{ticket}' });
export const supportSettingsSchema = z.object({ ticketUrlTemplate: ticketUrlTemplateSchema.nullable(), customerPolicy: customerPolicySchema });
export type SupportSettings = z.infer<typeof supportSettingsSchema>;
export const updateSupportSettingsSchema = supportSettingsSchema.partial().strict();
export type UpdateSupportSettings = z.input<typeof updateSupportSettingsSchema>;

export const ticketUrl = (template: string | null, ticketRef: string | null) =>
  template && ticketRef ? template.replace('{ticket}', () => encodeURIComponent(ticketRef)) : null;
