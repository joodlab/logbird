import { type CaseDetail, createCaseSchema, type SupportLookupResponse } from '@logbird/contracts';
import { Button } from '@logbird/ui/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@logbird/ui/components/ui/dialog';
import { Input } from '@logbird/ui/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@logbird/ui/components/ui/native-select';
import { cn } from '@logbird/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { XIcon } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { Timestamp } from '@/components/timestamp';
import { useOpenCase, useSupportLookup } from '@/lib/api/cases';
import { ApiRequestError, errorMessage } from '@/lib/api/errors';
import { eventQuery } from '@/lib/api/queries';
import { pluralize } from '@/lib/format';
import { recordLabel } from './case-copy';
import { Field, TextInput } from './parts';

type Match = SupportLookupResponse['data'][number];
const MATCHED: Record<Match['matched'][number], string> = { tenant: 'tenant', record: 'record', actor: 'person', operation: 'operation' };
const noRecord = '';

/**
 * Opens a case for one tenant in one environment. A customer reference finds them; it is sent in a request body and
 * never kept. With `eventId` (the Explorer's "Add to case" link) the case starts in that event's tenant and environment,
 * with the event as its first evidence.
 */
export function OpenCaseDialog({
  projectId,
  open,
  eventId,
  onClose,
  onOpened,
}: {
  projectId: string;
  open: boolean;
  eventId?: string;
  onClose: () => void;
  onOpened: (detail: CaseDetail) => void;
}) {
  const ids = useId();
  const [reference, setReference] = useState('');
  // Null until the person types or picks: the event's own tenant and environment fill in underneath.
  const [tenantId, setTenantId] = useState<string | null>(null);
  const [environment, setEnvironment] = useState<string | null>(null);
  const [recordKey, setRecordKey] = useState(noRecord);
  const [title, setTitle] = useState('');
  const [ticketRef, setTicketRef] = useState('');
  const [withEvent, setWithEvent] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const lookup = useSupportLookup(projectId);
  const create = useOpenCase(projectId);
  const event = useQuery({ ...eventQuery(projectId, eventId ?? ''), enabled: open && Boolean(eventId) });
  const from = event.data?.event;
  const tenant = tenantId ?? from?.tenant?.id ?? '';
  const env = environment ?? from?.environment ?? '';
  const chosen = lookup.data?.data.find((match) => match.tenant.id === tenant && match.environment === env);
  const records = chosen?.records ?? [];
  const attach = Boolean(eventId) && withEvent;

  const close = () => {
    setReference('');
    setTenantId(null);
    setEnvironment(null);
    setRecordKey(noRecord);
    setTitle('');
    setTicketRef('');
    setWithEvent(true);
    setErrors({});
    lookup.reset();
    create.reset();
    onClose();
  };
  const find = (submitted: FormEvent) => {
    submitted.preventDefault();
    submitted.stopPropagation();
    if (reference.trim()) lookup.mutate({ reference: reference.trim() });
  };
  const submit = (submitted: FormEvent) => {
    submitted.preventDefault();
    const record = records.find((entry) => recordLabel(entry) === recordKey);
    const parsed = createCaseSchema.safeParse({
      title,
      tenantId: tenant,
      environment: env,
      ...(record ? { record } : {}),
      ...(ticketRef.trim() ? { ticketRef: ticketRef.trim() } : {}),
      ...(attach && eventId ? { evidenceIds: [eventId] } : {}),
    });
    if (!parsed.success) {
      const invalid = Object.fromEntries(
        parsed.error.issues.map((issue) => [String(issue.path[0]), REQUIRED[String(issue.path[0])] ?? issue.message]),
      );
      setErrors(invalid);
      // The first field to correct, in the order the form shows them.
      const first = FIELDS.find((field) => invalid[field]);
      if (first) requestAnimationFrame(() => document.getElementById(`${ids}-${first}`)?.focus());
      return;
    }
    setErrors({});
    create.mutate(parsed.data, {
      onSuccess: (detail) => {
        close();
        onOpened(detail);
      },
    });
  };
  const refused =
    create.error instanceof ApiRequestError && create.error.code === 'evidence_unavailable'
      ? 'The event cannot be read for this tenant and environment. Remove it, or open the case where the event happened.'
      : create.error
        ? errorMessage(create.error)
        : null;

  return (
    <Dialog onOpenChange={(next) => (next ? undefined : close())} open={open}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Open case</DialogTitle>
        </DialogHeader>
        <form className="flex flex-col gap-2" onSubmit={find}>
          <Field id={`${ids}-reference`} label="Find the customer">
            <div className="flex gap-2">
              <Input
                autoComplete="off"
                id={`${ids}-reference`}
                onChange={(change) => setReference(change.target.value)}
                placeholder="Email, booking reference or transaction ID"
                spellCheck={false}
                value={reference}
              />
              <Button disabled={!reference.trim()} loading={lookup.isPending} type="submit" variant="outline">
                Find
              </Button>
            </div>
          </Field>
          {lookup.isError ? (
            <p className="text-destructive text-xs" role="alert">
              {errorMessage(lookup.error)}
            </p>
          ) : lookup.data ? (
            <LookupResult
              onPick={(match) => {
                setTenantId(match.tenant.id);
                setEnvironment(match.environment);
                setRecordKey(noRecord);
              }}
              picked={chosen}
              result={lookup.data}
            />
          ) : null}
        </form>
        <form className="flex flex-col gap-4" noValidate onSubmit={submit}>
          <div className="grid gap-3 sm:grid-cols-2">
            <TextInput
              error={errors.tenantId}
              id={`${ids}-tenantId`}
              label="Tenant ID"
              mono
              onChange={(value) => {
                setTenantId(value);
                setRecordKey(noRecord);
              }}
              value={tenant}
            />
            <TextInput error={errors.environment} id={`${ids}-environment`} label="Environment" mono onChange={setEnvironment} value={env} />
          </div>
          {records.length ? (
            <Field id={`${ids}-record`} label="Record">
              <NativeSelect className="w-full" id={`${ids}-record`} onChange={(change) => setRecordKey(change.target.value)} value={recordKey}>
                <NativeSelectOption value={noRecord}>The whole customer</NativeSelectOption>
                {records.map((record) => (
                  <NativeSelectOption key={recordLabel(record)} value={recordLabel(record)}>
                    {recordLabel(record)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
          ) : null}
          <TextInput error={errors.title} id={`${ids}-title`} label="Title" maxLength={200} onChange={setTitle} value={title} />
          <TextInput
            error={errors.ticketRef}
            id={`${ids}-ticketRef`}
            label="Ticket reference (optional)"
            mono
            onChange={setTicketRef}
            placeholder="SUP-1042"
            value={ticketRef}
          />
          {attach ? (
            <p className="flex items-center gap-2 text-sm" data-testid="starting-event">
              <span className="text-muted-foreground">First evidence</span>
              <code className="min-w-0 truncate font-mono text-xs">{eventId}</code>
              <Button aria-label="Open the case without this event" onClick={() => setWithEvent(false)} size="icon-xs" type="button" variant="ghost">
                <XIcon />
              </Button>
            </p>
          ) : null}
          {attach && event.data && !from?.tenant ? (
            <p className="text-muted-foreground text-xs">This event has no tenant. Enter the tenant the case is about.</p>
          ) : null}
          {refused ? (
            <p className="text-destructive text-sm" role="alert">
              {refused}
            </p>
          ) : null}
          <DialogFooter>
            <Button onClick={close} type="button" variant="outline">
              Cancel
            </Button>
            <Button loading={create.isPending} type="submit">
              Open case
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The form's fields, in order. Each input's id ends with its name. */
const FIELDS = ['tenantId', 'environment', 'title', 'ticketRef'] as const;
const REQUIRED: Record<string, string> = {
  title: 'Enter a title.',
  tenantId: 'Enter the tenant ID.',
  environment: 'Enter the environment.',
};

function LookupResult({ result, picked, onPick }: { result: SupportLookupResponse; picked: Match | undefined; onPick: (match: Match) => void }) {
  return (
    <div className="flex flex-col gap-2" data-testid="lookup-result">
      {result.data.length ? (
        <ul className="divide-y overflow-hidden rounded-lg border">
          {result.data.map((match) => (
            <li key={`${match.tenant.id}\n${match.environment}`}>
              <button
                aria-pressed={match === picked}
                className={cn(
                  'flex w-full items-center gap-3 px-3 py-2 text-start outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                  match === picked && 'bg-muted/60',
                )}
                onClick={() => onPick(match)}
                type="button"
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm">{match.tenant.name || match.tenant.id}</span>
                  <span className="truncate text-muted-foreground text-xs">
                    {match.environment}, matched as {match.matched.map((kind) => MATCHED[kind]).join(' and ')}
                  </span>
                </span>
                <Timestamp className="shrink-0 text-muted-foreground text-xs" format="relative" iso={match.lastEvent.timestamp} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm">No customer found for this reference.</p>
      )}
      <p className="text-muted-foreground text-xs">
        Searched <Timestamp format="date" iso={result.range.from} /> to <Timestamp format="date" iso={result.range.to} />.
        {result.complete ? '' : ' More events matched than were read, so some customers may be missing.'}
        {result.withoutTenant ? ` ${pluralize(result.withoutTenant, 'matching event')} without a tenant cannot start a case.` : ''}
      </p>
    </div>
  );
}
