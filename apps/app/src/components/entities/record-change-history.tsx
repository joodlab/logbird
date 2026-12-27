import type { AuditEvent } from '@logbird/contracts';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Badge } from '@logbird/ui/components/ui/badge';
import { Button, buttonVariants } from '@logbird/ui/components/ui/button';
import { NativeSelect, NativeSelectOption } from '@logbird/ui/components/ui/native-select';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@logbird/ui/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@logbird/ui/components/ui/tooltip';
import { cn } from '@logbird/ui/lib/utils';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { BookOpenIcon, ChevronDownIcon, ChevronRightIcon, HistoryIcon, Loader2Icon } from 'lucide-react';
import { Fragment, useId, useMemo, useState } from 'react';
import { RecordHistoryFilters } from '@/components/entities/record-history-filters';
import { ChangeEvidence } from '@/components/explorer/change-evidence';
import { ChangeValue } from '@/components/explorer/change-value';
import { EventSheet } from '@/components/explorer/event-sheet';
import { NotRecorded } from '@/components/not-recorded';
import { Timestamp } from '@/components/timestamp';
import {
  agentRun,
  changeMoments,
  compareFields,
  connects,
  cutEvents,
  type Doubt,
  doubts,
  type FieldHistory,
  type FieldValue,
  historyScopes,
  isHiddenValue,
  type RecordChange,
  type RecordRef,
  recordChanges,
  recordChangesQuery,
  releaseOf,
} from '@/lib/api/record-history';
import { CHANGE_VALUE_WRAP, changeDisplayParts, changeFieldLabel, changeValuePreview, changeValueText, middleTruncate } from '@/lib/change-values';
import { personLabel } from '@/lib/events';
import { formatNumber, formatTimestamp, pluralize } from '@/lib/format';
import { historyFilterTerms } from '@/lib/history-filters';
import { supportAgentName } from '@/lib/impersonation';
import { placeholderKeys } from '@/lib/placeholders';
import { andQuery, formatTerm } from '@/lib/query-language';
import { ALL_RANGE } from '@/lib/range';
import { useConsoleZone } from '@/lib/time-zone';

/** What the Changes view keeps in the URL. `since` and `at` are ISO instants; `field` is the open field. */
export interface RecordChangesState {
  since?: string;
  at?: string;
  field?: string;
  env?: string;
  ev?: string;
}

const DOUBT: Record<Doubt, { label: string; detail: string }> = {
  record_not_stated: {
    label: 'Record not stated',
    detail: 'The event names several records and does not say which one this change belongs to.',
  },
  // The words the event drawer uses for the same commit state.
  commit_unknown: { label: 'Not confirmed', detail: 'The source could not tell whether this change was saved.' },
  from_later_change: {
    label: 'From a later change',
    detail: 'No change was recorded before this moment. This is the value the next change says it replaced.',
  },
};

const SHOWN_CHANGES = 5;
const VALUE_LIMIT = 80;
const instant = (iso: string | undefined) => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
};

/** A badge whose explanation opens on hover and on keyboard focus. Pressing it never toggles the row it sits in. */
function Exception({ label, detail }: { label: string; detail: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        onClick={(event) => event.stopPropagation()}
        render={<Badge className="h-auto max-w-full whitespace-normal rounded-md text-start" render={<button type="button" />} variant="secondary" />}
      >
        {label}
      </TooltipTrigger>
      <TooltipContent>{detail}</TooltipContent>
    </Tooltip>
  );
}

/** The last value recorded for a field, with whatever makes it uncertain. */
function RecordedValue({ value }: { value: FieldValue | null }) {
  if (!value) return <NotRecorded className="text-[13px]" />;
  const { change } = value.source;
  const [text, kind] = value.side === 'after' ? [change.after, change.afterKind] : [change.before, change.beforeKind];
  const hidden = isHiddenValue(text);
  const full = hidden ? 'value redacted' : changeValueText(text, kind);
  const shown = hidden ? full : middleTruncate(changeValuePreview(text, kind), VALUE_LIMIT);
  const why = doubts(value);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span
        className={cn(
          CHANGE_VALUE_WRAP,
          'whitespace-break-spaces font-mono text-[12px]',
          (hidden || kind === 'absent') && 'text-muted-foreground italic',
        )}
        dir="auto"
        title={shown === full ? undefined : full}
      >
        {shown}
      </span>
      {why.map((doubt) => (
        <Exception key={doubt} {...DOUBT[doubt]} />
      ))}
    </span>
  );
}

/** "Sam acting as Lina", as the operation page says it; the executor when no person caused it. */
function who(event: AuditEvent): string {
  const actor = personLabel(event.actor);
  const agent = supportAgentName(event);
  if (agent) return `${agent} acting as ${actor || 'an unknown customer'}`;
  return actor || event.executor?.name || event.executor?.id || '';
}

function ChangeRow({
  change,
  previous,
  projectId,
  onOpen,
}: {
  change: RecordChange;
  /** The change recorded before this one on the same field. */
  previous: RecordChange | undefined;
  projectId: string;
  onOpen: () => void;
}) {
  const { event } = change;
  const parts = changeDisplayParts(change.change);
  const name = who(event);
  const run = agentRun(event);
  const release = releaseOf(event);
  const linkClass =
    'rounded-sm underline decoration-muted-foreground/50 underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50';
  return (
    <li className="flex flex-col gap-1 py-2">
      <button
        aria-label={`Open the event of ${formatTimestamp(event.timestamp)}`}
        className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 rounded-md text-start text-[13px] outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 sm:grid-cols-[150px_minmax(0,1fr)_auto]"
        onClick={onOpen}
        type="button"
      >
        <span className="flex flex-col text-muted-foreground text-xs">
          <span className="tabular-nums">{formatTimestamp(event.timestamp)}</span>
          {name ? <bdi className="truncate">{name}</bdi> : null}
        </span>
        <span className="col-span-2 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 sm:col-span-1">
          {parts.before ? <ChangeValue before kind={change.change.beforeKind} limit={VALUE_LIMIT} tabIndex={-1} text={change.change.before} /> : null}
          {parts.before && parts.after ? <span className="text-muted-foreground">→</span> : null}
          {parts.after ? <ChangeValue kind={change.change.afterKind} limit={VALUE_LIMIT} tabIndex={-1} text={change.change.after} /> : null}
        </span>
        <ChevronRightIcon aria-hidden className="col-start-2 row-start-1 size-4 text-muted-foreground sm:col-start-3" />
      </button>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs sm:ps-[162px]">
        {/* Every change here is this record's: only an unusual commit state is worth a mark. */}
        <ChangeEvidence change={{ ...change.change, record: undefined }} targets={event.targets} />
        {change.attribution === 'not_stated' ? <Exception {...DOUBT.record_not_stated} /> : null}
        {connects(previous, change) === false ? (
          <Exception
            detail="This change starts from a value other than the one recorded before it. A change in between may not have been recorded."
            label="Gap before this change"
          />
        ) : null}
        {event.context.operationId ? (
          <Link
            className={linkClass}
            params={{ projectId, operationId: event.context.operationId }}
            search={{ focus: event.id }}
            to="/p/$projectId/operations/$operationId"
          >
            Open operation
          </Link>
        ) : null}
        {run ? (
          <Link
            className={linkClass}
            params={{ projectId }}
            search={{ range: ALL_RANGE, q: formatTerm('attr.metadata.agent.runId', run.runId) }}
            to="/p/$projectId/events"
          >
            {run.agent ? (
              <>
                Agent run by <bdi>{run.agent}</bdi>
              </>
            ) : (
              'Agent run'
            )}
          </Link>
        ) : null}
        {release ? (
          <span>
            Release <bdi className="font-mono text-[11px]">{release}</bdi>
          </span>
        ) : null}
      </div>
    </li>
  );
}

/** One field's changes, newest first. */
function FieldChanges({ row, projectId, onOpen }: { row: FieldHistory; projectId: string; onOpen: (eventId: string) => void }) {
  const [all, setAll] = useState(false);
  // `between` is oldest first, and each change is checked against the one recorded before it, in or out of the window.
  const newestFirst = row.between.toReversed();
  const shown = all ? newestFirst : newestFirst.slice(0, SHOWN_CHANGES);
  const rest = newestFirst.length - shown.length;
  if (newestFirst.length === 0) return <p className="py-2 text-muted-foreground text-xs">No change of this field was recorded in this period.</p>;
  return (
    <>
      <ul className="flex flex-col divide-y divide-border/60">
        {shown.map((change) => (
          <ChangeRow
            change={change}
            key={`${change.event.id}:${change.index}`}
            onOpen={() => onOpen(change.event.id)}
            previous={row.changes[row.changes.indexOf(change) - 1]}
            projectId={projectId}
          />
        ))}
      </ul>
      {rest > 0 ? (
        <Button className="mb-2 self-start" onClick={() => setAll(true)} size="xs" variant="ghost">
          Show {formatNumber(rest)} more
        </Button>
      ) : null}
    </>
  );
}

function MomentSelect({
  label,
  value,
  options,
  none,
  onChange,
}: {
  label: string;
  value: string | undefined;
  options: { value: string; label: string }[];
  /** What the empty choice is called. */
  none: string;
  onChange: (value: string | undefined) => void;
}) {
  const id = useId();
  // A moment from a shared link that is not one of this record's change times still shows what it is.
  const listed = !value || options.some((option) => option.value === value);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <label className="shrink-0 text-muted-foreground text-xs" htmlFor={id}>
        {label}
      </label>
      <NativeSelect className="min-w-0" id={id} onChange={(event) => onChange(event.target.value || undefined)} size="sm" value={value ?? ''}>
        <NativeSelectOption value="">{none}</NativeSelectOption>
        {listed || !value ? null : <NativeSelectOption value={value}>{formatTimestamp(value)}</NativeSelectOption>}
        {options.map((option) => (
          <NativeSelectOption key={option.value} value={option.value}>
            {option.label}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </span>
  );
}

interface RecordChangeHistoryProps {
  projectId: string;
  record: RecordRef;
  /** The filter that selects the record's events. */
  baseQuery: string;
  /** The window the history is read over. */
  range: string;
  /** The history's own query: the tenant chosen there applies here too. */
  query: string;
  onQueryChange: (query: string) => void;
  state: RecordChangesState;
  onChange: (patch: RecordChangesState) => void;
}

/**
 * What a record's events recorded for each of its fields: the last value at a moment, compared with an earlier moment
 * when one is chosen, and every change behind it. It shows what the product sent and says where that is not enough:
 * a change that names no record, one that was not confirmed or was rolled back, a redacted value, a gap between two
 * changes, and history that is not loaded.
 */
export function RecordChangeHistory({ projectId, record, baseQuery, range, query, onQueryChange, state, onChange }: RecordChangeHistoryProps) {
  useConsoleZone(); // Moments are labelled in the console zone: re-render when the reader switches it.
  const tenant = historyFilterTerms(query, 'tenant')[0]?.value ?? undefined;
  const recordQuery = andQuery(andQuery(baseQuery, tenant ? formatTerm('tenant', tenant) : ''), state.env ? formatTerm('env', state.env) : '');
  const read = useInfiniteQuery(recordChangesQuery(projectId, range, recordQuery));
  const events = useMemo(() => read.data?.pages.flatMap((page) => page.data) ?? [], [read.data]);
  const { type, id } = record;
  const changes = useMemo(() => recordChanges(events, { type, id }), [events, type, id]);
  const since = instant(state.since);
  const at = instant(state.at);
  const rows = useMemo(() => compareFields(changes, since, at), [changes, since, at]);
  const [unchangedShown, setUnchangedShown] = useState(false);

  const scopes = historyScopes(events);
  const environments = [...new Set([...scopes.environments, ...(state.env ? [state.env] : [])])];
  // A record id is only unique inside one tenant and one environment: values from two of them are never combined.
  const missingTenant = scopes.tenants.length > 0 && events.some((event) => !event.tenant?.id);
  const mixed = scopes.tenants.length > 1 || missingTenant || scopes.environments.length > 1;
  const moments = changeMoments(changes);
  const comparing = since !== null;
  const changed = comparing ? rows.filter((row) => row.between.length > 0) : rows;
  const unchanged = comparing ? rows.filter((row) => row.between.length === 0) : [];
  const visible = unchangedShown ? [...changed, ...unchanged] : changed;
  const cut = cutEvents(events).length;
  const oldest = events.at(-1);
  const selected = state.ev ? events.find((event) => event.id === state.ev) : undefined;

  const filters = (
    <>
      <RecordHistoryFilters
        baseQuery={baseQuery}
        fieldFilters={false}
        live={false}
        missingTenant={missingTenant}
        onChange={(next) => onQueryChange(next)}
        projectId={projectId}
        query={query}
        rows={events}
      />
      {environments.length > 1 || state.env ? (
        <div className="flex min-w-0 shrink-0 flex-col gap-2 border-b px-4 py-3 text-xs">
          {environments.length > 1 ? (
            <p className="text-muted-foreground">This record ID appears in more than one environment. Choose an environment to see its changes.</p>
          ) : null}
          <fieldset aria-label="Filter changes by environment" className="flex min-w-0 flex-wrap items-center gap-1.5 p-0.5">
            {environments.map((environment) => (
              <Button
                aria-pressed={state.env === environment}
                key={environment}
                onClick={() =>
                  onChange({ env: state.env === environment ? undefined : environment, field: undefined, since: undefined, at: undefined })
                }
                size="xs"
                variant={state.env === environment ? 'secondary' : 'outline'}
              >
                <bdi className="truncate font-mono">{environment}</bdi>
              </Button>
            ))}
          </fieldset>
        </div>
      ) : null}
    </>
  );

  if (read.isPending) {
    return (
      <div className="flex flex-col gap-2 p-4">
        <Skeleton className="h-8 w-80 max-w-full" />
        {placeholderKeys(8).map((key) => (
          <Skeleton className="h-9 w-full" key={key} />
        ))}
      </div>
    );
  }
  if (read.isError && events.length === 0) return <ErrorState error={read.error} onRetry={() => read.refetch()} size="sm" />;

  if (events.length === 0) {
    return (
      <>
        {filters}
        <EmptyState
          description="None of this record's events in this range carries a list of changed fields."
          icon={HistoryIcon}
          size="sm"
          title="No changes recorded"
        >
          <Link className={buttonVariants({ size: 'sm', variant: 'outline' })} hash="envelope" params={{ projectId }} to="/p/$projectId/setup">
            <BookOpenIcon />
            How to send changes
          </Link>
        </EmptyState>
      </>
    );
  }

  const sinceOptions = moments
    .filter((moment) => at === null || Date.parse(moment) <= at)
    .map((moment) => ({ value: new Date(Date.parse(moment) - 1).toISOString(), label: `Before ${formatTimestamp(moment)}` }));
  const atOptions = moments.map((moment) => ({ value: moment, label: formatTimestamp(moment) }));
  const atLabel = state.at && at !== null ? formatTimestamp(state.at) : 'Latest';
  const sinceLabel =
    sinceOptions.find((option) => option.value === state.since)?.label ?? (state.since && comparing ? formatTimestamp(state.since) : '');

  return (
    <>
      {filters}
      {mixed ? null : (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2.5">
            <MomentSelect
              label="Values at"
              none="Latest"
              // An earlier moment to compare with must stay before the one shown.
              onChange={(next) => onChange({ at: next, ...(since !== null && next && since >= Date.parse(next) ? { since: undefined } : {}) })}
              options={atOptions}
              value={state.at}
            />
            <MomentSelect
              label="Compare with"
              none="No earlier moment"
              onChange={(next) => onChange({ since: next })}
              options={sinceOptions}
              value={state.since}
            />
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            <Table className="text-[13px] max-sm:block">
              <TableHeader className="max-sm:sr-only">
                <TableRow className="hover:bg-transparent">
                  <TableHead className="ps-4 font-normal text-muted-foreground text-xs">Field</TableHead>
                  {comparing ? <TableHead className="font-normal text-muted-foreground text-xs">{sinceLabel}</TableHead> : null}
                  <TableHead className="font-normal text-muted-foreground text-xs">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            className="rounded-sm underline decoration-dotted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                            type="button"
                          />
                        }
                      >
                        {comparing || at !== null ? atLabel : 'Latest value'}
                      </TooltipTrigger>
                      <TooltipContent className="max-w-72">
                        The last value each field was recorded with, by event time. A change your product did not send is not here.
                      </TooltipContent>
                    </Tooltip>
                  </TableHead>
                  <TableHead className="pe-4 font-normal text-muted-foreground text-xs">{comparing ? 'Changes' : 'Last change'}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="max-sm:block">
                {visible.map((row) => {
                  const open = state.field === row.field;
                  const last = row.between.at(-1);
                  const name = changeFieldLabel(row.field);
                  return (
                    <Fragment key={row.field}>
                      <TableRow
                        className={cn('cursor-pointer max-sm:grid max-sm:grid-cols-2 max-sm:px-4 max-sm:py-3', open && 'bg-muted/40')}
                        onClick={() => onChange({ field: open ? undefined : row.field })}
                      >
                        <TableCell className="whitespace-normal ps-4 align-top max-sm:col-span-2 max-sm:p-0 sm:min-w-36 sm:max-w-64">
                          <button
                            aria-expanded={open}
                            aria-label={`${open ? 'Hide' : 'Show'} the changes of ${name}`}
                            className="flex min-w-0 items-start gap-1.5 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                            onClick={(event) => {
                              event.stopPropagation();
                              onChange({ field: open ? undefined : row.field });
                            }}
                            type="button"
                          >
                            {open ? (
                              <ChevronDownIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            ) : (
                              <ChevronRightIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            )}
                            <bdi className={cn(CHANGE_VALUE_WRAP, 'font-mono text-[12px]')}>{name}</bdi>
                          </button>
                        </TableCell>
                        {comparing ? (
                          <TableCell className="whitespace-normal align-top max-sm:min-w-0 max-sm:ps-0">
                            <span aria-hidden className="block text-muted-foreground text-xs sm:hidden">
                              Earlier
                            </span>
                            <RecordedValue value={row.from} />
                          </TableCell>
                        ) : null}
                        <TableCell
                          className={cn('whitespace-normal align-top max-sm:min-w-0 max-sm:pe-0', !comparing && 'max-sm:col-span-2 max-sm:ps-0')}
                        >
                          {comparing ? (
                            <span aria-hidden className="block text-muted-foreground text-xs sm:hidden">
                              Later
                            </span>
                          ) : null}
                          <RecordedValue value={row.to} />
                        </TableCell>
                        <TableCell className="pe-4 align-top text-muted-foreground text-xs max-sm:col-span-2 max-sm:p-0">
                          {comparing ? pluralize(row.between.length, 'change') : last ? <Timestamp iso={last.event.timestamp} /> : null}
                        </TableCell>
                      </TableRow>
                      {open ? (
                        <TableRow className="hover:bg-transparent max-sm:block">
                          <TableCell className="whitespace-normal px-4 py-0 max-sm:block" colSpan={comparing ? 4 : 3}>
                            <div className="flex flex-col ps-5.5">
                              <FieldChanges onOpen={(ev) => onChange({ ev })} projectId={projectId} row={row} />
                            </div>
                          </TableCell>
                        </TableRow>
                      ) : null}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
            <div className="flex flex-col items-start gap-2 px-4 py-3 text-muted-foreground text-xs empty:hidden">
              {comparing && changed.length === 0 ? <p>No change was recorded between these moments.</p> : null}
              {unchanged.length > 0 && !unchangedShown ? (
                <Button onClick={() => setUnchangedShown(true)} size="xs" variant="ghost">
                  Show {pluralize(unchanged.length, 'field')} without a change
                </Button>
              ) : null}
              {cut > 0 ? <p>{pluralize(cut, 'event')} listed more changes than Logbird indexes. Fields past that limit are not shown.</p> : null}
              {read.hasNextPage && oldest && !read.isError ? (
                <p className="flex flex-wrap items-center gap-2">
                  <span>
                    Changes before <Timestamp iso={oldest.timestamp} /> are not loaded.
                  </span>
                  <Button disabled={read.isFetchingNextPage} onClick={() => read.fetchNextPage()} size="xs" variant="outline">
                    {read.isFetchingNextPage ? <Loader2Icon className="animate-spin" /> : null}
                    Load older changes
                  </Button>
                </p>
              ) : null}
              {read.isError ? (
                <p className="flex flex-wrap items-center gap-2">
                  <span>Older changes could not be loaded.</span>
                  <Button onClick={() => read.fetchNextPage()} size="xs" variant="outline">
                    Retry
                  </Button>
                </p>
              ) : null}
            </div>
          </div>
        </>
      )}
      <EventSheet
        event={selected ?? null}
        onOpenChange={(open) => {
          if (!open) onChange({ ev: undefined });
        }}
        open={Boolean(selected)}
        projectId={projectId}
      />
    </>
  );
}
