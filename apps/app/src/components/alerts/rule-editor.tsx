import { ALERT_GROUP_BY, ALERT_RULE_KINDS, type AlertGroupBy, type AlertOverview, type AlertRule, type AlertRuleKind } from '@logbird/contracts';
import { ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { Checkbox } from '@logbird/ui/components/ui/checkbox';
import { Input } from '@logbird/ui/components/ui/input';
import { Label } from '@logbird/ui/components/ui/label';
import { NativeSelect, NativeSelectOption } from '@logbird/ui/components/ui/native-select';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { Textarea } from '@logbird/ui/components/ui/textarea';
import { cn } from '@logbird/ui/lib/utils';
import { useDebouncedValue } from '@tanstack/react-pacer';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDownIcon } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { alertErrorText, alertMutationRetry, alertPreviewQuery, alertsApi, alertsKey } from '@/lib/api/alerts';
import { webhooksQuery } from '@/lib/api/queries';
import { personLabel } from '@/lib/events';
import { useOrganization } from '@/lib/organization';
import { queryProblem, queryProblemText } from '@/lib/query-error';
import { displayUrl } from '@/lib/webhooks';
import { GROUP_LABEL, KIND_LABEL } from './alert-text';
import {
  createBody,
  formFrom,
  MORE_FIELDS,
  type NumberField,
  previewQuery,
  previewText,
  type RuleErrors,
  type RuleField,
  type RuleForm,
  restartsRule,
  serverFieldErrors,
  updateBody,
  validateRule,
} from './rule-form';

/** Fields in reading order, to focus the first one that needs attention. */
const ORDER: RuleField[] = [
  'name',
  'kind',
  'captureSource',
  'captureSeverity',
  'q',
  'comparator',
  'value',
  'factor',
  'silenceMinutes',
  'windowMinutes',
  'groupBy',
  'emails',
  'webhookEndpointIds',
  ...MORE_FIELDS,
];

interface EditorProps {
  projectId: string;
  rule: AlertRule | null;
  overview: AlertOverview | undefined;
  onCancel: () => void;
  onSaved: (rule: AlertRule) => void;
}

/** The rule form, once the signed-in person is known: a new rule emails them unless they choose otherwise. */
export function RuleEditor(props: EditorProps) {
  const { me } = useOrganization();
  if (!me.data) return <Skeleton className="m-4 h-64" />;
  return <Editor {...props} userId={me.data.user.id} />;
}

function Editor({ projectId, rule, overview, onCancel, onSaved, userId }: EditorProps & { userId: string }) {
  const id = useId();
  const queryClient = useQueryClient();
  const [form, setForm] = useState(() => formFrom(rule, [userId]));
  const [errors, setErrors] = useState<RuleErrors>({});
  const [moreOpen, setMoreOpen] = useState(false);
  const set = (patch: Partial<RuleForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    // An edited field drops its old error; the rest stay until the next save.
    setErrors((current) => Object.fromEntries(Object.entries(current).filter(([field]) => field !== 'form' && !(field in patch))));
  };
  const showErrors = (next: RuleErrors) => {
    setErrors(next);
    if (MORE_FIELDS.some((field) => next[field])) setMoreOpen(true);
    const first = ORDER.find((field) => next[field]);
    if (first) requestAnimationFrame(() => document.getElementById(`${id}-${first}`)?.focus());
  };
  const save = useMutation({
    mutationFn: async (submitted: RuleForm) => {
      if (!rule) return alertsApi.create(projectId, createBody(submitted));
      const body = updateBody(rule, submitted);
      return body ? alertsApi.update(projectId, rule.id, body) : rule;
    },
    ...alertMutationRetry,
    onSuccess: async (saved) => {
      // The list is read again first, so the rule it opens on is the saved one.
      await queryClient.invalidateQueries({ queryKey: alertsKey(projectId) });
      onSaved(saved);
    },
    onError: (error, submitted) => {
      const onField = serverFieldErrors(error, submitted);
      showErrors(Object.keys(onField).length ? onField : { form: alertErrorText(error) });
    },
  });
  const input = (field: RuleField) => ({
    'aria-describedby': errors[field] ? `${id}-${field}-error` : undefined,
    'aria-invalid': Boolean(errors[field]) || undefined,
    id: `${id}-${field}`,
  });
  const error = (field: RuleField) => <FieldError id={`${id}-${field}-error`}>{errors[field]}</FieldError>;
  const number = (field: NumberField, label?: string) => (
    <Input
      {...input(field)}
      aria-label={label}
      className="w-24 tabular-nums"
      inputMode={field === 'factor' ? 'decimal' : 'numeric'}
      onChange={(event) => set({ [field]: event.target.value })}
      value={form[field]}
    />
  );
  /** A labelled number under More options. */
  const option = (field: NumberField, label: string) => (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={`${id}-${field}`}>{label}</Label>
      {number(field)}
      {error(field)}
    </div>
  );
  const { kind } = form;
  const closesAlerts =
    Boolean(rule?.firingGroups) && rule !== null && !Object.keys(validateRule(form)).length && restartsRule(updateBody(rule, form));

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        const next = validateRule(form);
        if (Object.keys(next).length) return showErrors(next);
        setErrors({});
        save.mutate(form);
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-name`}>Name</Label>
          <Input {...input('name')} autoComplete="off" maxLength={120} onChange={(event) => set({ name: event.target.value })} value={form.name} />
          {error('name')}
        </div>

        <div className="flex flex-col gap-4">
          {/* The kind of a saved rule cannot change. */}
          {rule ? null : (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-kind`}>Alert when</Label>
              <NativeSelect
                {...input('kind')}
                className="w-full"
                onChange={(event) => set({ kind: event.target.value as AlertRuleKind })}
                value={kind}
              >
                {ALERT_RULE_KINDS.map((option) => (
                  <NativeSelectOption key={option} value={option}>
                    {KIND_LABEL[option]}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          {kind === 'capture_health' ? (
            <>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-captureSource`}>Application</Label>
                <Input
                  {...input('captureSource')}
                  autoComplete="off"
                  list={`${id}-sources`}
                  maxLength={200}
                  onChange={(event) => set({ captureSource: event.target.value })}
                  value={form.captureSource}
                />
                <datalist id={`${id}-sources`}>
                  {overview?.capture.map(({ source }) => (
                    <option key={source} value={source} />
                  ))}
                </datalist>
                {error('captureSource')}
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-captureSeverity`}>Problems</Label>
                <NativeSelect
                  {...input('captureSeverity')}
                  className="w-full"
                  onChange={(event) => set({ captureSeverity: event.target.value as RuleForm['captureSeverity'] })}
                  value={form.captureSeverity}
                >
                  <NativeSelectOption value="warning">All problems</NativeSelectOption>
                  <NativeSelectOption value="critical">Critical problems</NativeSelectOption>
                </NativeSelect>
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-q`}>Events (all if empty)</Label>
              <Textarea
                {...input('q')}
                autoCapitalize="off"
                autoComplete="off"
                className="font-mono"
                onChange={(event) => set({ q: event.target.value })}
                placeholder="action:auth.sign_in outcome:failure"
                rows={2}
                spellCheck={false}
                value={form.q}
              />
              {error('q')}
            </div>
          )}
          {kind === 'threshold' ? (
            <fieldset className="flex flex-col gap-1.5">
              <legend className="sr-only">Limit</legend>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <NativeSelect
                  {...input('comparator')}
                  aria-label="Comparison"
                  onChange={(event) => set({ comparator: event.target.value as RuleForm['comparator'] })}
                  value={form.comparator}
                >
                  <NativeSelectOption value=">">More than</NativeSelectOption>
                  <NativeSelectOption value="<">Fewer than</NativeSelectOption>
                </NativeSelect>
                {number('value', 'Number of events')}
                events in
                {number('windowMinutes', 'Minutes')}
                minutes
              </div>
              {error('value')}
              {error('windowMinutes')}
            </fieldset>
          ) : null}
          {kind === 'threshold' && form.comparator === '>' ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-groupBy`}>Count events</Label>
              <NativeSelect
                {...input('groupBy')}
                className="w-full"
                onChange={(event) => set({ groupBy: event.target.value as AlertGroupBy | '' })}
                value={form.groupBy}
              >
                <NativeSelectOption value="">Together</NativeSelectOption>
                {ALERT_GROUP_BY.map((group) => (
                  <NativeSelectOption key={group} value={group}>
                    For each {GROUP_LABEL[group]}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {error('groupBy')}
            </div>
          ) : null}
          {kind === 'spike' ? (
            <fieldset className="flex flex-col gap-1.5">
              <legend className="sr-only">Limit</legend>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                At least
                {number('factor', 'Times the usual number of events')}
                times the usual events in
                {number('windowMinutes', 'Minutes')}
                minutes
              </div>
              {error('factor')}
              {error('windowMinutes')}
            </fieldset>
          ) : null}
          {kind === 'silence' ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                No events for
                {number('silenceMinutes', 'Minutes without events')}
                minutes
              </div>
              {error('silenceMinutes')}
            </div>
          ) : null}
          {errors.q ? null : <Preview form={form} projectId={projectId} />}
        </div>

        <RecipientFields errors={errors} form={form} id={id} onChange={set} projectId={projectId} />

        <div className="flex flex-col gap-4">
          <button
            aria-controls={`${id}-more`}
            aria-expanded={moreOpen}
            className="flex items-center gap-1.5 self-start rounded-sm font-medium text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            onClick={() => setMoreOpen(!moreOpen)}
            type="button"
          >
            <ChevronDownIcon aria-hidden className={cn('size-4 text-muted-foreground', !moreOpen && '-rotate-90 rtl:rotate-90')} />
            More options
          </button>
          <div className="flex flex-col gap-4" hidden={!moreOpen} id={`${id}-more`}>
            {kind === 'match' ? option('quietMinutes', 'Resolve after this many minutes without a match') : null}
            {kind === 'spike' ? option('minCount', 'Fewest events that can alert') : null}
            {kind === 'spike' ? option('baselineMinutes', 'Minutes used to work out the usual number') : null}
            {kind === 'capture_health' ? option('staleMinutes', 'Alert after this many minutes without a report') : null}
            {kind === 'silence' ? (
              <div className="flex items-center gap-2">
                <Checkbox
                  checked={form.silenceArm === 'now'}
                  id={`${id}-silenceArm`}
                  onCheckedChange={(checked) => set({ silenceArm: checked ? 'now' : 'first_event' })}
                />
                <Label htmlFor={`${id}-silenceArm`}>Alert even if no event ever arrives</Label>
              </div>
            ) : null}
            {option('cooldownMinutes', 'Minutes between messages')}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-description`}>Description</Label>
              <Textarea
                {...input('description')}
                maxLength={500}
                onChange={(event) => set({ description: event.target.value })}
                rows={2}
                value={form.description}
              />
              {error('description')}
            </div>
          </div>
        </div>
      </div>
      <div className="flex flex-col gap-3 border-t p-4">
        {errors.form ? <FieldError id={`${id}-form-error`}>{errors.form}</FieldError> : null}
        {closesAlerts ? <p className="text-muted-foreground text-sm">Saving this change closes the rule’s open alerts.</p> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onCancel} type="button" variant="ghost">
            Cancel
          </Button>
          <Button loading={save.isPending} type="submit">
            {rule ? 'Save rule' : 'Create rule'}
          </Button>
        </div>
      </div>
    </form>
  );
}

function FieldError({ id, children }: { id: string; children: ReactNode }) {
  return children ? (
    <p className="text-destructive text-sm" id={id} role="alert">
      {children}
    </p>
  ) : null;
}

/** What the condition counts now, so a limit can be chosen from real numbers. The line keeps its height while it loads. */
function Preview({ projectId, form }: { projectId: string; form: RuleForm }) {
  const query = previewQuery(form);
  // Compared as text: the query is rebuilt on every render.
  const [debounced] = useDebouncedValue(JSON.stringify(query), { wait: 400 });
  const settled = debounced === JSON.stringify(query);
  const preview = useQuery({ ...alertPreviewQuery(projectId, query ?? { kind: 'match' }), enabled: query !== null && settled });
  if (!query) return null;
  const problem = settled ? queryProblem(preview.error, 'query') : null;
  return (
    <p className="min-h-5 text-muted-foreground text-sm" data-testid="rule-preview" role="status">
      {!settled || preview.isPending
        ? 'Counting matching events…'
        : problem
          ? queryProblemText(problem, form.q)
          : preview.data
            ? previewText(query, preview.data)
            : 'Matching events could not be counted.'}
    </p>
  );
}

const toggled = (list: string[], value: string, on: boolean) => (on ? [...list, value] : list.filter((other) => other !== value));

function RecipientFields({
  projectId,
  form,
  errors,
  id,
  onChange,
}: {
  projectId: string;
  form: RuleForm;
  errors: RuleErrors;
  id: string;
  onChange: (patch: Partial<RuleForm>) => void;
}) {
  const { org } = useOrganization();
  const webhooks = useQuery(webhooksQuery(projectId));
  if (org.isPending || webhooks.isPending) return <Skeleton className="h-24 w-full" />;
  const failed = org.isError ? org : webhooks.isError ? webhooks : null;
  if (failed && !(org.data && webhooks.data))
    return <ErrorState error={failed.error} onRetry={() => failed.refetch()} size="sm" title="Could not load recipients" />;
  const members = org.data?.members ?? [];
  // A webhook limited to a tenant or record cannot receive alerts. One already chosen stays listed, so it can be removed.
  const endpoints = (webhooks.data ?? []).filter((endpoint) => endpoint.scope === null || form.webhookEndpointIds.includes(endpoint.id));
  const people = [
    ...members.map(({ userId, user }) => ({ id: userId, label: personLabel(user) })),
    ...form.emails.filter((userId) => !members.some((member) => member.userId === userId)).map((userId) => ({ id: userId, label: 'Former member' })),
  ];
  const targets = [
    ...endpoints.map((endpoint) => ({ id: endpoint.id, label: endpoint.description || displayUrl(endpoint.url).host })),
    ...form.webhookEndpointIds
      .filter((endpointId) => !endpoints.some((endpoint) => endpoint.id === endpointId))
      .map((endpointId) => ({ id: endpointId, label: 'Deleted webhook' })),
  ];
  return (
    <div className="flex flex-col gap-4">
      <Choices
        choices={people}
        error={errors.emails}
        id={`${id}-emails`}
        label="Email"
        onChange={(userId, on) => onChange({ emails: toggled(form.emails, userId, on) })}
        selected={form.emails}
      />
      {targets.length ? (
        <Choices
          choices={targets}
          error={errors.webhookEndpointIds}
          id={`${id}-webhookEndpointIds`}
          label="Webhooks"
          onChange={(endpointId, on) => onChange({ webhookEndpointIds: toggled(form.webhookEndpointIds, endpointId, on) })}
          selected={form.webhookEndpointIds}
        />
      ) : null}
    </div>
  );
}

function Choices({
  id,
  label,
  choices,
  selected,
  error,
  onChange,
}: {
  id: string;
  label: string;
  choices: { id: string; label: string }[];
  selected: string[];
  error?: string;
  onChange: (id: string, on: boolean) => void;
}) {
  return (
    // Focusable from code, so a rejected save lands here.
    <fieldset aria-describedby={error ? `${id}-error` : undefined} className="flex min-w-0 flex-col gap-1.5 outline-none" id={id} tabIndex={-1}>
      <legend className="mb-2 font-medium text-sm">{label}</legend>
      <div className="flex max-h-48 flex-col gap-2 overflow-y-auto p-0.5">
        {choices.map((choice) => (
          // the checkbox inside is the control
          <label className="flex min-w-0 items-center gap-2 text-sm" key={choice.id}>
            <Checkbox checked={selected.includes(choice.id)} onCheckedChange={(checked) => onChange(choice.id, Boolean(checked))} />
            <span className="truncate">{choice.label}</span>
          </label>
        ))}
      </div>
      <FieldError id={`${id}-error`}>{error}</FieldError>
    </fieldset>
  );
}
