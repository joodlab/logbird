import {
  type AlertGroupBy,
  type AlertRule,
  type AlertRuleKind,
  type CreateAlertRule,
  createAlertRuleSchema,
  type UpdateAlertRule,
} from '@logbird/contracts';
import type { AlertPreview, AlertPreviewQuery } from '@/lib/api/alerts';
import { ApiRequestError } from '@/lib/api/errors';
import { formatNumber, pluralize } from '@/lib/format';
import { queryProblem, queryProblemText } from '@/lib/query-error';
import { lastMinutesText } from './alert-text';

/** Number inputs hold what was typed. The bounds are the contract's (contracts/alerts.ts). */
const NUMBERS = {
  windowMinutes: { min: 1, max: 1440 },
  value: { min: 0, max: 1_000_000_000 },
  factor: { min: 1.1, max: 1000, decimal: true },
  baselineMinutes: { min: 10, max: 1440 },
  minCount: { min: 1, max: 1_000_000_000 },
  silenceMinutes: { min: 1, max: 1440 },
  quietMinutes: { min: 1, max: 1440 },
  staleMinutes: { min: 2, max: 1440 },
  cooldownMinutes: { min: 0, max: 1440 },
} as const;
export type NumberField = keyof typeof NUMBERS;

export type RuleForm = Record<NumberField, string> & {
  kind: AlertRuleKind;
  name: string;
  description: string;
  q: string;
  comparator: '>' | '<';
  groupBy: AlertGroupBy | '';
  silenceArm: 'first_event' | 'now';
  captureSource: string;
  captureSeverity: 'warning' | 'critical';
  emails: string[];
  webhookEndpointIds: string[];
};
export type RuleField = keyof RuleForm;
export type RuleErrors = Partial<Record<RuleField | 'form', string>>;

/** The number fields of each kind, in reading order. `cooldownMinutes` applies to all. */
const KIND_NUMBERS: Record<AlertRuleKind, NumberField[]> = {
  match: ['quietMinutes'],
  threshold: ['value', 'windowMinutes'],
  spike: ['factor', 'windowMinutes', 'minCount', 'baselineMinutes'],
  silence: ['silenceMinutes'],
  capture_health: ['staleMinutes'],
};
/** Fields kept under "More options". */
export const MORE_FIELDS: readonly RuleField[] = ['quietMinutes', 'minCount', 'baselineMinutes', 'staleMinutes', 'cooldownMinutes', 'description'];

export function formFrom(rule: AlertRule | null, defaultEmails: string[] = []): RuleForm {
  return {
    kind: rule?.kind ?? 'match',
    name: rule?.name ?? '',
    description: rule?.description ?? '',
    q: rule?.q ?? '',
    windowMinutes: String(rule?.windowMinutes ?? 10),
    comparator: rule?.comparator ?? '>',
    value: String(rule?.value ?? 5),
    groupBy: rule?.groupBy ?? '',
    baselineMinutes: String(rule?.baselineMinutes ?? 1440),
    factor: String(rule?.factor ?? 3),
    minCount: String(rule?.minCount ?? 10),
    silenceMinutes: String(rule?.silenceMinutes ?? 30),
    silenceArm: rule?.silenceArm ?? 'first_event',
    quietMinutes: String(rule?.quietMinutes ?? 15),
    captureSource: rule?.captureSource ?? '',
    captureSeverity: rule?.captureSeverity ?? 'warning',
    staleMinutes: String(rule?.staleMinutes ?? 15),
    cooldownMinutes: String(rule?.cooldownMinutes ?? 15),
    emails: rule?.channels.emails ?? defaultEmails,
    webhookEndpointIds: rule?.channels.webhookEndpointIds ?? [],
  };
}

const parseNumber = (text: string) => (text.trim() === '' ? Number.NaN : Number(text));

export function validateRule(form: RuleForm): RuleErrors {
  const errors: RuleErrors = {};
  if (!form.name.trim()) errors.name = 'Enter a name.';
  if (form.kind === 'capture_health' && !form.captureSource.trim()) errors.captureSource = 'Enter the application.';
  for (const field of [...KIND_NUMBERS[form.kind], 'cooldownMinutes'] as const) {
    const { min, max } = NUMBERS[field];
    const decimal = 'decimal' in NUMBERS[field];
    const limit = field === 'windowMinutes' && form.kind === 'spike' ? 360 : max;
    const value = parseNumber(form[field]);
    if (!(value >= min && value <= limit) || (!decimal && !Number.isInteger(value)))
      errors[field] = `Enter a ${decimal ? 'number' : 'whole number'} from ${formatNumber(min)} to ${formatNumber(limit)}.`;
  }
  if (form.kind === 'spike' && !errors.windowMinutes && !errors.baselineMinutes && Number(form.baselineMinutes) < 2 * Number(form.windowMinutes))
    errors.baselineMinutes = `Enter at least ${pluralize(2 * Number(form.windowMinutes), 'minute')}, twice the time above.`;
  return errors;
}

/** The body of a valid form: the shared settings and only the fields its kind uses. */
function ruleBody(form: RuleForm) {
  const { kind } = form;
  const numbers = Object.fromEntries(KIND_NUMBERS[kind].map((field) => [field, Number(form[field])]));
  return {
    name: form.name.trim(),
    description: form.description.trim() || null,
    q: kind === 'capture_health' ? '' : form.q.trim(),
    cooldownMinutes: Number(form.cooldownMinutes),
    channels: { emails: form.emails, webhookEndpointIds: form.webhookEndpointIds },
    ...numbers,
    ...(kind === 'threshold' && { comparator: form.comparator, groupBy: form.comparator === '>' && form.groupBy ? form.groupBy : null }),
    ...(kind === 'silence' && { silenceArm: form.silenceArm }),
    ...(kind === 'capture_health' && { captureSource: form.captureSource.trim(), captureSeverity: form.captureSeverity }),
  };
}

export const createBody = (form: RuleForm): CreateAlertRule => createAlertRuleSchema.parse({ kind: form.kind, ...ruleBody(form) });

/**
 * Only what changed: saving an unchanged condition would still be safe, but a changed one closes the rule's open alerts.
 * Null when there is nothing to save.
 */
export function updateBody(rule: AlertRule, form: RuleForm): UpdateAlertRule | null {
  const before: Record<string, unknown> = ruleBody(formFrom(rule));
  const changed = Object.entries(ruleBody(form)).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(before[field]));
  return changed.length ? Object.fromEntries(changed) : null;
}

/** Whether saving closes the rule's open alerts and starts it over. */
export const restartsRule = (body: UpdateAlertRule | null): boolean =>
  Object.keys(body ?? {}).some((field) => !['name', 'description', 'cooldownMinutes', 'channels'].includes(field));

const FIELDS = new Set<string>([...Object.keys(NUMBERS), 'name', 'description', 'q', 'comparator', 'groupBy', 'captureSource', 'captureSeverity']);
/** Server errors beside the field they are about. Empty when the error is about none of them. */
export function serverFieldErrors(error: unknown, form: RuleForm): RuleErrors {
  const problem = queryProblem(error, 'query');
  if (problem) return { q: queryProblemText(problem, form.q) };
  if (!(error instanceof ApiRequestError)) return {};
  if (error.code === 'alert_recipient_invalid') return { emails: 'One of these people is no longer in this workspace.' };
  if (error.code === 'alert_channel_invalid' || error.code === 'alert_channel_scoped')
    return { webhookEndpointIds: 'One of these webhooks was deleted or can no longer receive alerts.' };
  if (error.code !== 'validation_error' || !Array.isArray(error.details)) return {};
  const errors: RuleErrors = {};
  for (const issue of error.details as { path?: unknown[]; message?: string }[]) {
    const field = String(issue.path?.[0]);
    if (FIELDS.has(field)) errors[field as RuleField] ??= issue.message || 'This value is not accepted.';
  }
  return errors;
}

/** What to count for "matches now"; null while the form cannot be counted. */
export function previewQuery(form: RuleForm): AlertPreviewQuery | null {
  const { kind } = form;
  if (kind === 'capture_health') return null;
  const errors = validateRule(form);
  const q = form.q.trim();
  if (kind === 'silence') return { kind, q };
  if (kind === 'match') return { kind, q, windowMinutes: 1440 };
  if (errors.windowMinutes || errors.baselineMinutes) return null;
  const windowMinutes = Number(form.windowMinutes);
  if (kind === 'spike') return { kind, q, windowMinutes, baselineMinutes: Number(form.baselineMinutes) };
  return { kind, q, windowMinutes, ...(form.comparator === '>' && form.groupBy && { groupBy: form.groupBy }) };
}

export function previewText(query: AlertPreviewQuery, { value, expected, groups }: AlertPreview): string {
  if (query.kind === 'silence')
    return value === null
      ? 'No events matched in the last 24 hours.'
      : value < 1
        ? 'An event matched less than a minute ago.'
        : `The last event matched ${pluralize(value, 'minute')} ago.`;
  const during = `in ${lastMinutesText(query.windowMinutes ?? 0)}`;
  const [top] = groups;
  if (query.groupBy && top) return `The highest is ${top.key} with ${pluralize(top.count, 'event')} ${during}.`;
  const usual = expected === null ? '' : `, usually about ${formatNumber(Math.round(expected))}`;
  return `${pluralize(value ?? 0, 'event')} matched ${during}${usual}.`;
}
