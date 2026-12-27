import type { AuditEvent, CaseDetail, CaseGap, InternalSummary } from '@logbird/contracts';
import { OutcomeBadge } from '@logbird/ui/components/badges';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { Checkbox } from '@logbird/ui/components/ui/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@logbird/ui/components/ui/dropdown-menu';
import { Input } from '@logbird/ui/components/ui/input';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { cn } from '@logbird/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowRightIcon, MoreHorizontalIcon } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { toast } from 'sonner';
import { ActionName } from '@/components/action-name';
import { Timestamp } from '@/components/timestamp';
import { type CaseChangeInput, caseRelatedQuery, internalSummaryQuery, useCaseChange } from '@/lib/api/cases';
import { ApiRequestError, errorMessage } from '@/lib/api/errors';
import { pluralize } from '@/lib/format';
import { placeholderKeys } from '@/lib/placeholders';
import { formatTerm } from '@/lib/query-language';
import { CAUSES_END, recordLabel, SETTLEMENT_LABELS, sideText } from './case-copy';
import { CasesLink, EventLine, Field, GapList } from './parts';

type Fact = InternalSummary['facts'][number];
const UNREADABLE = 'This event cannot be read in this case. It may be past retention, belong to another tenant or environment, or not exist.';

/** Why the server refused a change, in the reader's words. */
export function changeProblem(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.code === 'evidence_unavailable') return UNREADABLE;
    if (error.code === 'case_changed') return 'Someone else changed this case. It has been loaded again: check it, then repeat your change.';
  }
  return errorMessage(error);
}

/**
 * The events a case rests on. A case stores only their ids, so everything shown here is read again inside the case's
 * tenant and environment: an event that can no longer be read says so and shows nothing else.
 */
export function CaseEvidence({
  projectId,
  detail,
  eventId,
  onEventAdded,
}: {
  projectId: string;
  detail: CaseDetail;
  eventId?: string;
  onEventAdded: () => void;
}) {
  const summary = useQuery(internalSummaryQuery(projectId, detail.id));
  const change = useCaseChange(projectId, detail);
  const editable = detail.permissions.edit && detail.status === 'open';
  const send = (input: CaseChangeInput, done?: () => void) =>
    change.mutate([input], {
      onSuccess: done,
      onError: (error) => toast.error('Could not change the evidence', { description: changeProblem(error) }),
    });

  const facts = summary.data?.facts ?? [];
  const gapsOf = (id: string) => (summary.data?.gaps ?? []).filter((gap) => gap.code !== 'evidence_unavailable' && gap.eventIds.includes(id));
  // The order the summary tells the story in, then the events it could not read.
  const readable = facts.flatMap((fact) => detail.evidence.filter((entry) => entry.eventId === fact.eventId).map((entry) => ({ fact, entry })));
  const unreadable = summary.data ? detail.evidence.filter((entry) => !facts.some((fact) => fact.eventId === entry.eventId)) : [];

  return (
    <div className="flex flex-col gap-4">
      {editable ? <AddEvent busy={change.isPending} eventId={eventId} held={detail.evidence} onAdd={send} onAdded={onEventAdded} /> : null}
      {/* The Explorer sent an event along, and this case cannot take it. */}
      {eventId && !editable && !detail.evidence.some((entry) => entry.eventId === eventId) ? (
        <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm" data-testid="event-not-added">
          <span>
            Event <code className="wrap-anywhere font-mono text-xs">{eventId}</code>{' '}
            {detail.permissions.edit ? 'cannot be added to a resolved case.' : 'cannot be added, because you can only view this case.'}
          </span>
          <CasesLink className="underline underline-offset-4" projectId={projectId} search={{ eventId }}>
            Choose another case
          </CasesLink>
        </p>
      ) : null}
      {detail.evidence.length === 0 ? (
        <div className="rounded-xl border border-dashed">
          <EmptyState
            description={editable ? 'Add an event by its ID, or find events in Search.' : undefined}
            size="sm"
            title="No evidence in this case"
          />
        </div>
      ) : summary.isPending ? (
        <div aria-busy="true" className="flex flex-col gap-2">
          {placeholderKeys(Math.min(detail.evidence.length, 5)).map((key) => (
            <Skeleton className="h-16 w-full" key={key} />
          ))}
        </div>
      ) : summary.isError ? (
        <ErrorState error={summary.error} onRetry={() => summary.refetch()} size="sm" title="Could not read the evidence" />
      ) : (
        <>
          <ul className="divide-y rounded-xl border bg-card shadow-xs" data-testid="case-evidence">
            {readable.map(({ fact, entry }) => (
              <EvidenceRow
                busy={change.isPending}
                caseId={detail.id}
                editable={editable}
                fact={fact}
                forCustomer={entry.forCustomer}
                gaps={gapsOf(entry.eventId)}
                held={detail.evidence}
                key={entry.eventId}
                onChange={send}
                projectId={projectId}
              />
            ))}
            {unreadable.map((entry) => (
              <li className="flex items-center gap-3 px-4 py-3" data-testid="evidence-unreadable" key={entry.eventId}>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <code className="truncate font-mono text-xs">{entry.eventId}</code>
                  <span className="text-muted-foreground text-xs">Not stored any more, or outside this case.</span>
                </span>
                {editable ? (
                  <Button disabled={change.isPending} onClick={() => send({ kind: 'evidence', remove: [entry.eventId] })} size="sm" variant="outline">
                    Remove
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          {/* The server reads the oldest event inside the case's tenant. Other tenants and events without one can reach further back. */}
          <p className="text-muted-foreground text-xs" data-testid="case-horizon">
            This project keeps events for {pluralize(summary.data.history.retentionDays, 'day')}.{' '}
            {summary.data.history.oldestEventAt ? (
              <>
                The oldest stored event of this tenant is from <Timestamp format="date" iso={summary.data.history.oldestEventAt} />.
              </>
            ) : (
              'No event of this tenant is stored.'
            )}
          </p>
        </>
      )}
    </div>
  );
}

function AddEvent({
  eventId,
  held,
  busy,
  onAdd,
  onAdded,
}: {
  eventId?: string;
  held: CaseDetail['evidence'];
  busy: boolean;
  onAdd: (input: CaseChangeInput, done?: () => void) => void;
  onAdded: () => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(eventId ?? '');
  const value = draft.trim();
  const already = held.some((entry) => entry.eventId === value);
  const submit = (submitted: FormEvent) => {
    submitted.preventDefault();
    if (!value || already) return;
    onAdd({ kind: 'evidence', set: [{ eventId: value }] }, () => {
      setDraft('');
      onAdded();
      toast.success('Event added to the case');
    });
  };
  return (
    <form className="flex max-w-xl flex-col gap-1.5" onSubmit={submit}>
      <Field error={already ? 'This event is already in the case.' : undefined} id={id} label="Event ID">
        <div className="flex gap-2">
          <Input
            aria-describedby={already ? `${id}-error` : undefined}
            aria-invalid={already || undefined}
            autoComplete="off"
            className="font-mono"
            id={id}
            maxLength={256}
            onChange={(change) => setDraft(change.target.value)}
            spellCheck={false}
            value={draft}
          />
          <Button disabled={!value || already} loading={busy} type="submit" variant="outline">
            Add event
          </Button>
        </div>
      </Field>
    </form>
  );
}

function EvidenceRow({
  projectId,
  caseId,
  fact,
  forCustomer,
  gaps,
  held,
  editable,
  busy,
  onChange,
}: {
  projectId: string;
  caseId: string;
  fact: Fact;
  forCustomer: boolean;
  gaps: CaseGap[];
  held: CaseDetail['evidence'];
  editable: boolean;
  busy: boolean;
  onChange: (input: CaseChangeInput) => void;
}) {
  const [related, setRelated] = useState(false);
  const who = fact.actor?.name || fact.actor?.id || fact.executor?.id || '';
  // "Partly confirmed" is spelled out per change below; an unconfirmed event says so in what it leaves open.
  const settled = fact.settlement === 'mixed' || fact.settlement === 'unknown' ? null : SETTLEMENT_LABELS[fact.settlement];
  return (
    <li
      className={cn('grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 px-4 py-3', editable && 'sm:grid-cols-[minmax(0,1fr)_auto_auto]')}
      data-testid="evidence-row"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <ActionName action={fact.action} className="text-[13px]" />
          {fact.outcome === 'success' ? null : <OutcomeBadge outcome={fact.outcome} />}
          {settled ? <span className="text-muted-foreground text-xs">{settled}</span> : null}
        </div>
        <p className="flex min-w-0 flex-wrap gap-x-3 text-muted-foreground text-xs">
          <Timestamp iso={fact.at} />
          {who ? <span className="truncate">{fact.onBehalfBy ? `${who}, through ${fact.onBehalfBy.name || fact.onBehalfBy.id}` : who}</span> : null}
          {fact.records.length ? <span className="truncate font-mono">{fact.records.map(recordLabel).join(', ')}</span> : null}
        </p>
      </div>
      {editable ? (
        // On a phone the checkbox goes under the event, so the event keeps the width of the row.
        // oxlint-disable-next-line jsx-a11y/label-has-associated-control -- the UI SDK checkbox inside is the control
        <label className="flex items-center gap-2 text-sm max-sm:order-1 max-sm:col-span-full sm:min-h-7 sm:self-start" data-testid="for-customer">
          <Checkbox
            checked={forCustomer}
            disabled={busy}
            onCheckedChange={(checked) => onChange({ kind: 'evidence', set: [{ eventId: fact.eventId, forCustomer: Boolean(checked) }] })}
          />
          In customer summary
        </label>
      ) : null}
      <div className="self-start justify-self-end">
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button aria-label={`More for ${fact.action}`} size="icon-sm" variant="ghost" />}>
            <MoreHorizontalIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => setRelated((shown) => !shown)}>
              {related ? 'Hide related events' : 'Show related events'}
            </DropdownMenuItem>
            <DropdownMenuItem
              render={<Link params={{ projectId }} search={{ q: formatTerm('id', fact.eventId), ev: fact.eventId }} to="/p/$projectId/events" />}
            >
              Open in Explorer
            </DropdownMenuItem>
            {editable ? (
              <DropdownMenuItem disabled={busy} onClick={() => onChange({ kind: 'evidence', remove: [fact.eventId] })} variant="destructive">
                Remove from case
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {fact.changes.length ? (
        <ul className="col-span-full flex flex-col gap-1 text-sm">
          {fact.changes.map((entry, index) => (
            // one event can change a field twice
            <li className="flex min-w-0 flex-wrap items-baseline gap-x-2" key={`${entry.field}-${index}`}>
              <span className="font-mono text-[12px] text-muted-foreground">{entry.field}</span>
              <Value name={`the old value of ${entry.field}`} side={entry.before} />
              <ArrowRightIcon aria-label="to" className="size-3 shrink-0 self-center text-muted-foreground" />
              <Value name={`the new value of ${entry.field}`} side={entry.after} />
              {fact.settlement === 'mixed' ? <span className="text-muted-foreground text-xs">{SETTLEMENT_LABELS[entry.settlement]}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      <GapList className="col-span-full" gaps={gaps} />
      {related ? (
        <div className="col-span-full max-sm:order-2">
          <Related busy={busy} caseId={caseId} editable={editable} eventId={fact.eventId} held={held} onChange={onChange} projectId={projectId} />
        </div>
      ) : null}
    </li>
  );
}

/** A stored value longer than this starts cut, so one long value does not push the rest of the list off the screen. */
const VALUE_PREVIEW = 120;

/** One side of a change. `name` says which value the button opens, for someone who hears only the button. */
function Value({ side, name }: { side: Fact['changes'][number]['before']; name: string }) {
  const id = useId();
  const [whole, setWhole] = useState(false);
  const { text, stated } = sideText(side);
  if (!stated) return <span className="min-w-0 text-muted-foreground text-xs">{text}</span>;
  // By code point: a cut never splits a character.
  const characters = [...text];
  const long = characters.length > VALUE_PREVIEW;
  return (
    <span className="min-w-0">
      <span className="wrap-anywhere font-mono text-[12px]" dir="auto" id={id}>
        {long && !whole ? `${characters.slice(0, VALUE_PREVIEW).join('')}…` : text}
      </span>
      {long ? (
        <button
          aria-controls={id}
          aria-expanded={whole}
          className="ms-2 rounded-sm text-muted-foreground text-xs underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setWhole(!whole)}
          type="button"
        >
          {whole ? 'Show less' : 'Show more'}
          <span className="sr-only"> of {name}</span>
        </button>
      ) : null}
    </span>
  );
}

/** What the events themselves say came before and after one event, and the other attempts of its job. */
function Related({
  projectId,
  caseId,
  eventId,
  held,
  editable,
  busy,
  onChange,
}: {
  projectId: string;
  caseId: string;
  eventId: string;
  held: CaseDetail['evidence'];
  editable: boolean;
  busy: boolean;
  onChange: (input: CaseChangeInput) => void;
}) {
  const related = useQuery(caseRelatedQuery(projectId, caseId, eventId));
  if (related.isPending) return <Skeleton className="h-20 w-full" />;
  if (related.isError) return <ErrorState error={related.error} onRetry={() => related.refetch()} size="sm" title="Could not read related events" />;
  const data = related.data;
  const byId = new Map(data.events.map((event) => [event.id, event]));
  const pick = (ids: readonly string[]) =>
    ids.map((id) => byId.get(id)).filter((event): event is AuditEvent => Boolean(event) && event?.id !== eventId);
  const stated = new Set([...data.causes, ...data.effects.map((effect) => effect.eventId)]);
  const sameOperation = data.records.flatMap((entry) =>
    entry.links.filter((link) => link.relation === 'same_operation' && !stated.has(link.eventId)).map((link) => link.eventId),
  );
  const groups = [
    { title: 'Caused by', events: pick(data.causes), note: CAUSES_END[data.causesEnd] },
    { title: 'Led to', events: pick(data.effects.map((effect) => effect.eventId)) },
    { title: 'In the same operation', events: pick([...new Set(sameOperation)]) },
    {
      title: 'Attempts of the same job',
      events: pick(data.retry?.attempts.map((attempt) => attempt.eventId) ?? []),
      note: data.retry?.missing.length ? `No event names attempt ${data.retry.missing.join(', ')}.` : undefined,
    },
  ].filter((group) => group.events.length || (group.title === 'Caused by' && data.causesEnd !== 'no_parent_stated'));
  const inCase = new Set(held.map((entry) => entry.eventId));
  return (
    <div className="flex flex-col gap-3 rounded-lg bg-muted/40 p-3" data-testid="related-events">
      {groups.length === 0 ? <p className="text-muted-foreground text-sm">The events name nothing related to this one.</p> : null}
      {groups.map((group) => (
        <section className="flex flex-col gap-2" key={group.title}>
          <h3 className="text-muted-foreground text-xs">{group.title}</h3>
          {group.events.map((event) => (
            <EventLine event={event} key={event.id} projectId={projectId}>
              {inCase.has(event.id) ? (
                <span className="text-muted-foreground text-xs">In this case</span>
              ) : editable ? (
                <Button disabled={busy} onClick={() => onChange({ kind: 'evidence', set: [{ eventId: event.id }] })} size="xs" variant="outline">
                  Add to case
                </Button>
              ) : null}
            </EventLine>
          ))}
          {group.note ? <p className="text-muted-foreground text-xs">{group.note}</p> : null}
        </section>
      ))}
      <GapList gaps={data.gaps} />
      {data.complete ? null : (
        <p className="text-muted-foreground text-xs" data-testid="related-incomplete">
          This list may be incomplete. {data.reasons.join(' ')}
        </p>
      )}
    </div>
  );
}
