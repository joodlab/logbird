import {
  type AuditEvent,
  type ConsoleEventDetail,
  compileQuestion,
  type EventDetail,
  encodeRecordPair,
  formatChangeTerm,
  formatRecordTerm,
} from '@logbird/contracts';
import { OutcomeBadge, OutcomeDot, SeverityBadge, TypePill } from '@logbird/ui/components/badges';
import { CopyButton, CopyValue } from '@logbird/ui/components/copy-button';
import { EntityAvatar, EntityChip } from '@logbird/ui/components/entity-chip';
import { JsonViewer } from '@logbird/ui/components/json-viewer';
import { StableText } from '@logbird/ui/components/stable-text';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Alert, AlertDescription } from '@logbird/ui/components/ui/alert';
import { Button } from '@logbird/ui/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@logbird/ui/components/ui/collapsible';

import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@logbird/ui/components/ui/sheet';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@logbird/ui/components/ui/tooltip';
import { useCopy } from '@logbird/ui/hooks/use-copy';
import { SUPPORT_SURFACE } from '@logbird/ui/lib/tones';
import { cn } from '@logbird/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import {
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CogIcon,
  FilterIcon,
  GitBranchIcon,
  InfoIcon,
  LifeBuoyIcon,
  LinkIcon,
  SearchXIcon,
  TerminalIcon,
  UserIcon,
  VenetianMaskIcon,
} from 'lucide-react';
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from 'react';
import { ActionName } from '@/components/action-name';
import { EntityLink, EntityProfileLink } from '@/components/entity-link';
import { SupportAgentLink } from '@/components/impersonation';
import { NotRecorded } from '@/components/not-recorded';
import { Timestamp } from '@/components/timestamp';
import { ApiRequestError } from '@/lib/api/errors';
import { eventQuery } from '@/lib/api/queries';
import { CHANGE_VALUE_WRAP, changeFieldLabel, changeValuePreview, isHiddenValue, middleTruncate } from '@/lib/change-values';
import { targetEntityId, typeIcon } from '@/lib/entities';
import {
  actorAttributeHint,
  childPreview,
  eventSentence,
  outcomeWasSent,
  parentActor,
  personLabel,
  roundsLargeNumbers,
  unlinkedPartyLabel,
} from '@/lib/events';
import { formatDuration, formatNumber, formatTimeMs } from '@/lib/format';
import { ingestCuts } from '@/lib/ingest-cuts';
import { formatTerm } from '@/lib/query-language';
import { eventCurl } from '@/lib/snippets';
import { useConsoleZone } from '@/lib/time-zone';
import { ChangeEvidence } from './change-evidence';
import { ChangeValue } from './change-value';
import { clientLine, listedAttributes, locationLine } from './event-enrichment';

interface EventSheetProps {
  projectId?: string;
  /** Row data shown instantly while the detail (payload, parents) loads. */
  event: AuditEvent | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPrev?: () => void;
  onNext?: () => void;
  /** Add a filter term to the current query. */
  onFilter?: (term: string) => void;
  /** When false, the event has no detail endpoint (workspace activity). */
  fetchDetail?: boolean;
  /** Set when a deep-linked event could not be loaded. */
  missingError?: unknown;
  /** The id that was asked for, named in the not-found message. */
  missingId?: string;
  /** Replaces the whole not-found description (e.g. the operation page: the event exists, but not in this operation). */
  missingDescription?: ReactNode;
  /**
   * Where focus goes when the sheet closes. The sheet opens from state (URL `?event=`), so it has no trigger to return
   * to by itself: pass the row that opened it.
   */
  finalFocus?: ComponentProps<typeof SheetContent>['finalFocus'];
}

export function EventSheet({
  projectId,
  event,
  open,
  onOpenChange,
  onPrev,
  onNext,
  onFilter,
  fetchDetail = true,
  missingError,
  missingId,
  missingDescription,
  finalFocus,
}: EventSheetProps) {
  const detail = useQuery({ ...eventQuery(projectId ?? '', event?.id ?? ''), enabled: open && fetchDetail && Boolean(projectId && event) });
  const e = detail.data?.event ?? event;
  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetContent className="w-full gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[640px]" finalFocus={finalFocus} showCloseButton>
        {e ? (
          <EventDetailBody
            canOpenCase={fetchDetail}
            detail={detail.data}
            detailError={detail.isError ? detail.error : null}
            detailLoading={fetchDetail && detail.isPending}
            event={e}
            onFilter={onFilter}
            onNext={onNext}
            onPrev={onPrev}
            onRetry={() => detail.refetch()}
            projectId={projectId}
          />
        ) : missingError ? (
          <div className="flex flex-1 items-center p-6">
            {missingError instanceof ApiRequestError && missingError.status === 404 ? (
              <>
                <SheetTitle className="sr-only">Event not found</SheetTitle>
                <EmptyState
                  className="w-full"
                  description={
                    missingDescription ?? (
                      <>
                        No event {missingId ? <span className="break-all font-mono text-foreground">{missingId}</span> : 'with this id'} is stored in
                        this project. It may be past the project's retention window, or the link has a typo.
                      </>
                    )
                  }
                  icon={SearchXIcon}
                  title="Event not found"
                />
              </>
            ) : (
              <>
                <SheetTitle className="sr-only">Could not load this event</SheetTitle>
                <ErrorState className="w-full" error={missingError} title="Could not load this event" />
              </>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-3 p-6">
            <SheetTitle className="sr-only">Loading event</SheetTitle>
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-6 w-3/4" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5 border-b px-5 py-4 last:border-b-0">
      <h3 className="font-medium text-sm">{title}</h3>
      {children}
    </section>
  );
}

/** What ingest cut from the indexed copy: plain text under the section title, pointing to the raw payload. */
function CutNote({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-1.5 text-muted-foreground text-xs" role="note">
      <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

/** Expands a list the drawer cut to its first few rows. */
function ShowMore({ hidden, expanded, onToggle }: { hidden: number; expanded: boolean; onToggle: () => void }) {
  return (
    <Button aria-expanded={expanded} className="-ms-2 self-start text-muted-foreground" onClick={onToggle} size="sm" variant="ghost">
      <ChevronDownIcon className={cn('transition-transform', expanded && 'rotate-180')} />
      {expanded ? 'Show fewer' : `Show ${formatNumber(hidden)} more`}
    </Button>
  );
}

/** The rows a long list starts with, and the rest on request. Key the list by its event, so the next one starts cut. */
function useCutList<T>(items: readonly T[], limit: number) {
  const [expanded, setExpanded] = useState(false);
  const more =
    items.length > limit ? <ShowMore expanded={expanded} hidden={items.length - limit} onToggle={() => setExpanded((open) => !open)} /> : null;
  return { visible: expanded ? items : items.slice(0, limit), more };
}

const TARGET_PREVIEW = 5;
const CHANGE_PREVIEW = 10;
const ATTRIBUTE_PREVIEW = 10;

function TargetList({ targets, projectId, onFilter }: { targets: AuditEvent['targets']; projectId?: string; onFilter?: (term: string) => void }) {
  const { visible, more } = useCutList(targets, TARGET_PREVIEW);
  return (
    <div className="flex flex-col gap-1">
      <ul className="flex flex-col">
        {visible.map((t) => (
          <li
            className={cn('group/kv relative -mx-2 flex items-center gap-2 rounded-md px-2 py-1.5', projectId && 'hover:bg-muted/50')}
            key={encodeRecordPair(t.type, t.id)}
          >
            <EntityAvatar icon={typeIcon('target', t.type)} id={targetEntityId(t.type, t.id)} name={t.name || t.id} size="md" square />
            <div className="flex min-w-0 flex-1 flex-col">
              {projectId ? (
                // The link covers its row; the filter button sits above it.
                <EntityProfileLink
                  className="truncate rounded-sm font-medium text-sm outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring/50"
                  id={targetEntityId(t.type, t.id)}
                  kind="target"
                  projectId={projectId}
                  type={t.type}
                >
                  {t.name || t.id}
                </EntityProfileLink>
              ) : (
                <span className="truncate font-medium text-sm">{t.name || t.id}</span>
              )}
              <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
                <span className="max-w-1/2 shrink-0 truncate">{t.type}</span>
                {t.name ? <span className="truncate font-mono">{t.id}</span> : null}
              </span>
            </div>
            <span className="relative z-10">
              <FilterButton onFilter={onFilter} term={formatRecordTerm(t.type, t.id)} />
            </span>
            {projectId ? <ArrowRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground rtl:rotate-180" /> : null}
          </li>
        ))}
      </ul>
      {more}
    </div>
  );
}

/** Indent per causation level, capped so a deep chain stays readable in a narrow drawer. */
const causationIndent = (depth: number) => Math.min(depth, 6) * 14;

function ChildEvents({
  preview: { total, shown, search },
  projectId,
  indent,
}: {
  preview: ReturnType<typeof childPreview>;
  projectId: string;
  indent: number;
}) {
  return (
    <>
      {shown.map((child) => (
        <li className="flex items-center gap-2 text-[13px]" key={child.id} style={{ paddingInlineStart: indent }}>
          <OutcomeDot outcome={child.outcome} />
          <Link
            className="min-w-0 truncate py-[3px] hover:underline"
            params={{ projectId }}
            search={(prev) => ({ ...prev, ev: child.id })}
            to="/p/$projectId/events"
          >
            <span className="sr-only">{child.outcome}: </span>
            <bdi dir="auto">{child.label}</bdi>
          </Link>
          <Timestamp className="shrink-0 font-mono text-[11px] text-muted-foreground" format="ms" iso={child.timestamp} />
        </li>
      ))}
      {search ? (
        <li className="flex items-center gap-2 pt-1 text-xs" style={{ paddingInlineStart: indent }}>
          <Link
            className="inline-flex items-center gap-1 font-medium text-brand hover:underline"
            params={{ projectId }}
            search={search}
            to="/p/$projectId/events"
          >
            {shown.length > 0 ? `View all ${total}` : `View the ${total} event${total === 1 ? '' : 's'} it caused`} in the explorer
            <ArrowRightIcon className="size-3" />
          </Link>
        </li>
      ) : null}
    </>
  );
}

/** Longer values make an unreadable filter, and soon one over the query limit. */
const MAX_FILTER_VALUE = 200;

type Change = AuditEvent['changes'][number];
type Side = 'before' | 'after';

const sideKind = (change: Change, side: Side) => (side === 'before' ? change.beforeKind : change.afterKind);
/** Hidden values are never a filter: what is left of them matches unrelated changes. */
const filterable = (change: Change, side: Side) =>
  Boolean(change.field && change[side] && change[side].length <= MAX_FILTER_VALUE && !isHiddenValue(change[side], sideKind(change, side)));
const filterText = (change: Change, side: Side) => middleTruncate(changeValuePreview(change[side]), 40);

/** What the field name of a change filters by: the same value change when both sides can be searched, else the field. */
export function changeFilter(change: Change): { term: string; label: string } | null {
  const { field, before, after } = change;
  if (!field) return null;
  if (filterable(change, 'before') && filterable(change, 'after')) {
    return {
      term: compileQuestion({ id: 'value_changed', field, before, after }).q,
      label: `Show events where ${field} changed from ${filterText(change, 'before')} to ${filterText(change, 'after')}`,
    };
  }
  return { term: formatTerm('changes.field', field), label: `Show events that changed ${field}` };
}

function ChangesTable({
  changes,
  targets,
  onFilter,
}: {
  changes: AuditEvent['changes'];
  targets: AuditEvent['targets'];
  onFilter?: (term: string) => void;
}) {
  const { visible, more } = useCutList(changes, CHANGE_PREVIEW);
  return (
    <div className="flex flex-col gap-1">
      <table className="w-full table-fixed text-[13px]">
        <thead className="border-b text-muted-foreground text-xs">
          <tr>
            <th className="w-1/3 py-1.5 pe-3 text-start font-medium sm:w-1/4">Field</th>
            <th className="w-1/3 py-1.5 pe-3 text-start font-medium sm:w-3/8">Before</th>
            <th className="w-1/3 py-1.5 text-start font-medium sm:w-3/8">After</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {visible.map((change, index) => {
            const filter = changeFilter(change);
            return (
              // the event's change list is positional and can repeat field names
              <tr key={`${index}:${change.field}`}>
                <td className="py-2 pe-3 align-top text-[12px] [overflow-wrap:anywhere]">
                  <div className="group/kv flex items-start justify-between gap-1">
                    <div className="min-w-0">
                      <span className="font-mono">{changeFieldLabel(change.field)}</span>
                      <ChangeEvidence change={change} targets={targets} />
                    </div>
                    {filter ? <CellFilter label={filter.label} onFilter={onFilter} term={filter.term} /> : null}
                  </div>
                </td>
                <ChangeCell change={change} onFilter={onFilter} side="before" />
                <ChangeCell change={change} onFilter={onFilter} side="after" />
              </tr>
            );
          })}
        </tbody>
      </table>
      {more}
    </div>
  );
}

function CellFilter(props: ComponentProps<typeof FilterButton>) {
  return (
    <span className="shrink-0 pointer-coarse:-my-2.5 pointer-coarse:-me-3">
      <FilterButton {...props} />
    </span>
  );
}

function ChangeCell({ change, side, onFilter }: { change: Change; side: Side; onFilter?: (term: string) => void }) {
  return (
    <td className="py-2 pe-3 align-top last:pe-0">
      <div className="group/kv flex items-start justify-between gap-1">
        <div className="min-w-0">
          <ChangeValue before={side === 'before'} kind={sideKind(change, side)} text={change[side]} />
        </div>
        {filterable(change, side) ? (
          <CellFilter
            label={`Show events where ${change.field} ${side === 'before' ? 'was' : 'became'} ${filterText(change, side)}`}
            onFilter={onFilter}
            term={formatChangeTerm(`change.${side}`, change.field, change[side])}
          />
        ) : null}
      </div>
    </td>
  );
}

function FilterButton({ term, label, onFilter }: { term: string; label?: string; onFilter?: (term: string) => void }) {
  if (!onFilter) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-label={label ?? `Filter by ${term}`}
            className="text-muted-foreground opacity-0 group-hover/kv:opacity-100 focus-visible:opacity-100 pointer-coarse:size-11 pointer-coarse:opacity-100"
            onClick={() => onFilter(term)}
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <FilterIcon />
      </TooltipTrigger>
      <TooltipContent>
        {label ?? (
          <>
            Filter by <span className="font-mono">{term}</span>
          </>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The drawer's title, at most three lines: a producer description can run to paragraphs and push the event's facts
 * below the fold. "Show all" expands it when it overflows. The clamp is visual only, so screen readers read it whole.
 */
function ClampedTitle({ text }: { text: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  // Overflow is measured only while clamped: expanded, the title never overflows, and dropping the toggle then would
  // take keyboard focus with it when "Show less" is pressed.
  // measure again when the text changes
  useEffect(() => {
    const el = ref.current;
    if (open || !el) return;
    let watching = true;
    const measure = () => {
      if (watching) setOverflows(el.scrollHeight > el.clientHeight + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    // A web font arriving can rewrap the text without resizing the clamped box.
    document.fonts?.ready.then(measure).catch(() => undefined);
    return () => {
      watching = false;
      observer.disconnect();
    };
  }, [text, open]);
  return (
    <div className="flex flex-col items-start gap-1">
      {/* Expanded, a very long title (up to 4,096 characters) scrolls inside its own region, so the toggle and the event's
          facts below stay reachable on a phone. */}
      <div className={cn('w-full', open && 'max-h-[40svh] overflow-y-auto')}>
        <SheetTitle
          className={cn(CHANGE_VALUE_WRAP, 'whitespace-break-spaces font-semibold text-[17px] leading-snug tracking-tight', !open && 'line-clamp-3')}
          dir="auto"
          ref={ref}
        >
          {text}
        </SheetTitle>
      </div>
      {overflows ? (
        <button
          aria-expanded={open}
          className="rounded-sm text-muted-foreground text-xs underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
          onClick={() => setOpen((v) => !v)}
          type="button"
        >
          {open ? 'Show less' : 'Show all'}
        </button>
      ) : null}
    </div>
  );
}

/** How long after it happened an event was received, never negative (a clock ahead of ours reads 0). */
const receivedAfterMs = (e: Pick<AuditEvent, 'receivedAt' | 'timestamp'>) => Math.max(0, Date.parse(e.receivedAt) - Date.parse(e.timestamp));

/** "20:04:49.796 (1 m 1 s after it happened)". */
const receivedLine = (e: Pick<AuditEvent, 'receivedAt' | 'timestamp'>) =>
  `${formatTimeMs(e.receivedAt)} (${formatDuration(receivedAfterMs(e))} after it happened)`;

function KV({
  label,
  value,
  mono = true,
  term,
  onFilter,
  copy = true,
  wrap = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
  term?: string;
  onFilter?: (t: string) => void;
  copy?: boolean;
  wrap?: boolean;
}) {
  if (!value) return null;
  return (
    <div className="group/kv grid min-h-7 grid-cols-[minmax(80px,28%)_minmax(0,1fr)_auto] items-center gap-2 text-[13px] sm:grid-cols-[120px_1fr_auto] sm:gap-3">
      <dt className="truncate text-muted-foreground">{label}</dt>
      {/* The filter action belongs to the value: inside the dd (a <dl> group may only hold dt/dd), laid out as the third
          grid column through display: contents. */}
      <dd className="contents">
        <span className="min-w-0">
          {copy ? (
            <CopyValue
              className={cn(!mono && 'font-sans text-[13px]', wrap && 'text-start [&>span]:whitespace-normal [&>span]:[overflow-wrap:anywhere]')}
              value={value}
            />
          ) : (
            <span className={cn(mono ? 'break-all font-mono text-[12px]' : '[overflow-wrap:anywhere]')}>{value}</span>
          )}
        </span>
        <span className="flex items-center">{term ? <FilterButton onFilter={onFilter} term={term} /> : null}</span>
      </dd>
    </div>
  );
}

function AttributeList({ entries, onFilter }: { entries: [string, string][]; onFilter?: (term: string) => void }) {
  const { visible, more } = useCutList(entries, ATTRIBUTE_PREVIEW);
  return (
    <div className="flex flex-col gap-1">
      <dl className="flex flex-col">
        {visible.map(([k, v]) => (
          <KV key={k} label={k} onFilter={onFilter} term={formatTerm(`attr.${k}`, v)} value={v} />
        ))}
      </dl>
      {more}
    </div>
  );
}

/** Neutral pill for events that did not send an outcome (stored as "success" by default). */
function OutcomeNotSent({ stored }: { stored: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            className="inline-flex h-5 cursor-default items-center gap-1.5 rounded-full bg-muted px-2 font-medium text-[11px] text-muted-foreground ring-1 ring-border ring-inset"
            data-testid="outcome-not-sent"
            type="button"
          >
            <span className="size-1.5 rounded-full border border-muted-foreground/60" />
            outcome not sent
          </button>
        }
      />
      <TooltipContent className="max-w-64">
        This event did not include an outcome, so Logbird files it as “{stored}” (it matches outcome:{stored}). Send outcome to record failures and
        denials.
      </TooltipContent>
    </Tooltip>
  );
}

/** "Not recorded", plus where the event (or the step that caused it) does name someone. */
function MissingActor({ event, detail, projectId }: { event: AuditEvent; detail?: EventDetail; projectId?: string }) {
  const fromAttribute = actorAttributeHint(event.attributes);
  const fromParent = detail ? parentActor(detail.parents) : null;
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="missing-actor">
      <NotRecorded />
      {fromAttribute ? (
        <span className="text-muted-foreground text-xs">
          Its <span className="font-mono">{fromAttribute.key}</span> attribute names{' '}
          <bdi className="font-medium text-foreground">{fromAttribute.value}</bdi>.
        </span>
      ) : null}
      {fromParent ? (
        <span className="flex min-w-0 flex-wrap items-center gap-1 text-muted-foreground text-xs">
          The step that caused it was done by
          {projectId && fromParent.id ? (
            <EntityProfileLink className="min-w-0 font-medium text-foreground hover:underline" id={fromParent.id} kind="actor" projectId={projectId}>
              <bdi className="truncate">{personLabel(fromParent)}</bdi>
            </EntityProfileLink>
          ) : (
            <bdi className="truncate font-medium text-foreground">{personLabel(fromParent)}</bdi>
          )}
        </span>
      ) : null}
      {fromAttribute || fromParent ? null : <span className="text-muted-foreground text-xs">The event did not include actor.id or actor.type.</span>}
    </div>
  );
}

function PartyCard({
  label,
  hint,
  icon,
  children,
  tone = 'default',
}: {
  label: string;
  hint: string;
  icon: ReactNode;
  children: ReactNode;
  tone?: 'default' | 'support';
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-2 overflow-hidden rounded-lg p-3', tone === 'support' ? SUPPORT_SURFACE : 'bg-muted/40')}>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              className="flex cursor-default items-center gap-1.5 self-start rounded-sm font-medium text-muted-foreground text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              type="button"
            />
          }
        >
          {icon}
          {label}
        </TooltipTrigger>
        <TooltipContent>{hint}</TooltipContent>
      </Tooltip>
      {children}
    </div>
  );
}

/** Opens a support case that starts with this event. A case belongs to one tenant, so only an event with a tenant has it. */
function OpenCaseLink({ projectId, eventId }: { projectId: string; eventId: string }) {
  return (
    <Button render={<Link params={{ projectId }} search={{ eventId }} to="/p/$projectId/cases" />} size="xs" variant="outline">
      <LifeBuoyIcon />
      Open case
    </Button>
  );
}

function EventDetailBody({
  event: e,
  detail,
  detailLoading,
  detailError,
  projectId,
  onPrev,
  onNext,
  onFilter,
  onRetry,
  canOpenCase,
}: {
  event: AuditEvent;
  detail: ConsoleEventDetail | undefined;
  detailLoading: boolean;
  detailError: unknown;
  projectId?: string;
  onPrev?: () => void;
  onNext?: () => void;
  onFilter?: (term: string) => void;
  onRetry: () => void;
  /** Workspace activity is not project evidence, so it has no cases. */
  canOpenCase: boolean;
}) {
  useConsoleZone(); // Range labels and times read the console zone: re-render when the reader switches it.
  const link = useCopy();
  const curl = useCopy();
  const router = useRouter();
  // Built by the router so the search params round-trip exactly (an id like "123" stays a string). The origin is read
  // when the link is copied, so the server and the browser render the same thing.
  const sharePath = projectId
    ? router.buildLocation({ to: '/p/$projectId/events', params: { projectId }, search: { q: formatTerm('id', e.id), ev: e.id } }).href
    : '';
  const ctx = e.context;
  const client = clientLine(ctx);
  const location = locationLine(ctx);
  // Sender-sent client and location attributes that the Client and Location rows already show are not listed again.
  const attributes = listedAttributes(e.attributes, ctx);
  const caused = detail && childPreview(detail);
  const depth = detail?.parents.length ?? 0;
  // Shown only when the raw payload below shows the payload (no error) and it confirms the counts.
  const cuts = ingestCuts(e, detailError ? undefined : detail?.payload);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex flex-col gap-3 border-b px-5 pt-4 pb-4">
        <div className="flex items-center gap-1 pe-10">
          <Button
            aria-label="Previous event"
            className="pointer-coarse:size-11"
            disabled={!onPrev}
            onClick={onPrev}
            size="icon-xs"
            title="Previous event (K)"
            variant="ghost"
          >
            <ChevronLeftIcon />
          </Button>
          <Button
            aria-label="Next event"
            className="pointer-coarse:size-11"
            disabled={!onNext}
            onClick={onNext}
            size="icon-xs"
            title="Next event (J)"
            variant="ghost"
          >
            <ChevronRightIcon />
          </Button>
        </div>
        {/* Keyed by event: the next event starts clamped, even when its sentence is the same. */}
        <ClampedTitle key={e.id} text={eventSentence(e)} />
        <SheetDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
          {outcomeWasSent(detail?.payload) === false ? (
            <OutcomeNotSent stored={e.outcome} />
          ) : e.outcome === 'success' ? (
            <span className="inline-flex items-center gap-1.5">
              <OutcomeDot outcome="success" />
              success
            </span>
          ) : (
            <OutcomeBadge outcome={e.outcome} />
          )}
          <SeverityBadge hideInfo severity={e.severity} />
          <ActionName action={e.action} className="text-[12.5px]" />
          <Timestamp className="text-muted-foreground" format="full" iso={e.timestamp} />
        </SheetDescription>
        <div className="flex flex-wrap items-center gap-2">
          {sharePath ? (
            <Button onClick={() => link.copy(`${window.location.origin}${sharePath}`)} size="xs" variant="outline">
              <LinkIcon />
              <StableText reserve={['Copy link', 'Link copied']}>{link.copied ? 'Link copied' : 'Copy link'}</StableText>
            </Button>
          ) : null}
          <Button onClick={() => curl.copy(eventCurl(e))} size="xs" variant="outline">
            <TerminalIcon />
            <StableText reserve={['Copy as curl', 'Copied']}>{curl.copied ? 'Copied' : 'Copy as curl'}</StableText>
          </Button>
          {ctx.operationId && projectId ? (
            <Button
              render={
                <Link params={{ projectId, operationId: ctx.operationId }} search={{ focus: e.id }} to="/p/$projectId/operations/$operationId" />
              }
              size="xs"
              variant="outline"
            >
              <GitBranchIcon />
              View operation
            </Button>
          ) : null}
          {projectId && canOpenCase && e.tenant?.id ? <OpenCaseLink eventId={e.id} projectId={projectId} /> : null}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <Section title="Who">
          {e.impersonator ? (
            <Alert className="py-2" role="note" variant="support">
              <VenetianMaskIcon aria-hidden />
              <AlertDescription className="text-[13px] text-foreground">
                <span>
                  Support agent <bdi className="font-medium">{e.impersonator.name || e.impersonator.id}</bdi> did this while signed in as{' '}
                  <bdi className="font-medium">{personLabel(e.actor) || 'an unknown customer'}</bdi>.
                </span>
              </AlertDescription>
            </Alert>
          ) : null}
          <div className={cn('grid gap-2', e.impersonator ? 'sm:grid-cols-3' : 'sm:grid-cols-2')}>
            <PartyCard
              hint={e.impersonator ? 'The account that was used' : 'Who caused the event'}
              icon={<UserIcon className="size-3" />}
              label="Actor"
            >
              {e.actor ? (
                <div className="flex min-w-0 flex-col gap-1">
                  {!e.actor.id ? (
                    <PartyWithoutId party={e.actor} />
                  ) : projectId ? (
                    <EntityLink id={e.actor.id} kind="actor" name={e.actor.name} projectId={projectId} type={e.actor.type} />
                  ) : (
                    <span className="truncate text-sm">{personLabel(e.actor)}</span>
                  )}
                  <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
                    <PartyType type={e.actor.type} />
                    {e.actor.id ? <span className="truncate font-mono">{e.actor.id}</span> : null}
                  </span>
                  {/* The email once: not again when the first line already shows it (no name, or a name that is the email). */}
                  {e.actor.email && actorFirstLine(e.actor, Boolean(projectId)) !== e.actor.email.trim() ? (
                    <span className="truncate text-muted-foreground text-xs">{e.actor.email}</span>
                  ) : null}
                </div>
              ) : (
                <MissingActor detail={detail} event={e} projectId={projectId} />
              )}
            </PartyCard>
            <PartyCard hint="The app, service or job that carried it out" icon={<CogIcon className="size-3" />} label="Executor">
              {e.executor ? (
                <div className="flex min-w-0 flex-col gap-1">
                  {!e.executor.id ? (
                    <PartyWithoutId party={e.executor} />
                  ) : projectId ? (
                    <EntityLink
                      id={e.executor.id}
                      kind="executor"
                      name={e.executor.name || e.executor.id}
                      projectId={projectId}
                      type={e.executor.type}
                    />
                  ) : (
                    <span className="truncate text-sm">{e.executor.name || e.executor.id}</span>
                  )}
                  <span className="flex flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
                    <PartyType type={e.executor.type} />
                    {e.executor.jobId ? (
                      <span>
                        job <span className="font-mono">{e.executor.jobId}</span>
                      </span>
                    ) : null}
                    {e.executor.attempt > 1 ? <TypePill tone="warning">attempt {e.executor.attempt}</TypePill> : null}
                  </span>
                </div>
              ) : (
                <NotRecorded />
              )}
            </PartyCard>
            {e.impersonator ? (
              <PartyCard
                hint="The support agent at the keyboard"
                icon={<VenetianMaskIcon className="size-3 text-support" />}
                label="Support"
                tone="support"
              >
                <div className="flex min-w-0 flex-col gap-1">
                  {/* Sent with a name and no id (#409): there is no agent page to link to, so name them only. */}
                  {!e.impersonator.id ? (
                    <>
                      <PartyWithoutId party={e.impersonator} />
                      <span className="text-muted-foreground text-xs">No support agent ID recorded</span>
                    </>
                  ) : projectId ? (
                    <SupportAgentLink
                      agentId={e.impersonator.id}
                      className="min-w-0 rounded-sm outline-none hover:underline hover:decoration-muted-foreground/40 hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring/50"
                      projectId={projectId}
                    >
                      <EntityChip id={e.impersonator.id} name={e.impersonator.name || e.impersonator.id} />
                    </SupportAgentLink>
                  ) : (
                    <span className="truncate text-sm">{e.impersonator.name || e.impersonator.id}</span>
                  )}
                  {e.impersonator.id ? <span className="truncate font-mono text-muted-foreground text-xs">{e.impersonator.id}</span> : null}
                  {projectId && e.impersonator.id ? (
                    <SupportAgentLink
                      agentId={e.impersonator.id}
                      className="inline-flex items-center gap-1 self-start whitespace-nowrap text-muted-foreground text-xs underline-offset-2 hover:text-foreground hover:underline"
                      projectId={projectId}
                    >
                      Everything they did as support
                      <ArrowRightIcon aria-hidden className="size-3 shrink-0" />
                    </SupportAgentLink>
                  ) : null}
                </div>
              </PartyCard>
            ) : null}
          </div>
          {e.tenant ? (
            <div className="group/kv flex items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2">
              <div className="flex min-w-0 items-center gap-2 text-sm">
                <span className="font-medium text-muted-foreground text-xs">Tenant</span>
                {projectId ? <EntityLink id={e.tenant.id} kind="tenant" name={e.tenant.name} projectId={projectId} /> : <span>{e.tenant.name}</span>}
                <span className="hidden truncate font-mono text-muted-foreground text-xs sm:inline">{e.tenant.id}</span>
              </div>
              <FilterButton onFilter={onFilter} term={formatTerm('tenant', e.tenant.id)} />
            </div>
          ) : null}
        </Section>

        {e.targets.length > 0 || cuts.targets ? (
          <Section title="Targets">
            {cuts.targets ? (
              <CutNote>
                {formatNumber(cuts.targets.indexed)} of {formatNumber(cuts.targets.sent)} targets can be searched. The raw payload has them all.
              </CutNote>
            ) : null}
            <TargetList key={e.id} onFilter={onFilter} projectId={projectId} targets={e.targets} />
          </Section>
        ) : null}

        {e.changes.length > 0 || cuts.changes ? (
          <Section title="Changes">
            {cuts.changes ? (
              <CutNote>
                {formatNumber(cuts.changes.indexed)} of {formatNumber(cuts.changes.sent)} changes are shown and can be searched. The raw payload has
                them all.
              </CutNote>
            ) : null}
            {cuts.changeFields ? (
              <CutNote>
                {cuts.changeFields === 1 ? '1 field name is' : `${formatNumber(cuts.changeFields)} field names are`} shortened to 256 characters. The
                raw payload has the full {cuts.changeFields === 1 ? 'name' : 'names'}.
              </CutNote>
            ) : null}
            <ChangesTable changes={e.changes} key={e.id} onFilter={onFilter} targets={e.targets} />
          </Section>
        ) : null}

        {ctx.parentEventId || ctx.operationId || caused?.total ? (
          <Section title="Cause and effects">
            {detailLoading ? (
              <Skeleton className="h-8 w-full" />
            ) : (
              <ol aria-label="Cause and effects" className="flex flex-col">
                {(detail?.parents ?? []).map((p, i) => (
                  <li className="flex items-center gap-2 text-[13px]" key={p.id} style={{ paddingInlineStart: causationIndent(i) }}>
                    <OutcomeDot outcome={p.outcome} />
                    {projectId ? (
                      <Link
                        className="min-w-0 truncate py-[3px] hover:underline"
                        dir="auto"
                        params={{ projectId }}
                        search={(prev) => ({ ...prev, ev: p.id })}
                        to="/p/$projectId/events"
                      >
                        {eventSentence(p)}
                      </Link>
                    ) : (
                      <span className="truncate" dir="auto">
                        {eventSentence(p)}
                      </span>
                    )}
                    <Timestamp className="shrink-0 font-mono text-[11px] text-muted-foreground" format="ms" iso={p.timestamp} />
                  </li>
                ))}
                <li className="flex items-center gap-2 font-medium text-[13px]" style={{ paddingInlineStart: causationIndent(depth) }}>
                  <OutcomeDot outcome={e.outcome} />
                  <span className="min-w-0 truncate">This event</span>
                  {caused?.total ? (
                    <span className="shrink-0 font-normal text-muted-foreground text-xs">
                      caused {caused.total} event{caused.total === 1 ? '' : 's'}
                    </span>
                  ) : null}
                </li>
                {caused?.total && projectId ? <ChildEvents preview={caused} indent={causationIndent(depth + 1)} projectId={projectId} /> : null}
                {ctx.parentEventId === e.id ? (
                  <li className="text-muted-foreground text-xs">This event names itself as its parent, so it has no parent to show.</li>
                ) : ctx.parentEventId && detailError ? (
                  <li className="text-muted-foreground text-xs">
                    Could not load this event's parents.{' '}
                    <button className="font-medium text-foreground underline-offset-2 hover:underline" onClick={onRetry} type="button">
                      Try again
                    </button>
                  </li>
                ) : ctx.parentEventId && detail && detail.parents.length === 0 ? (
                  <li className="text-muted-foreground text-xs">Parent {ctx.parentEventId} is not stored (outside retention or never sent).</li>
                ) : null}
              </ol>
            )}
          </Section>
        ) : null}

        <Section title="Context">
          <dl className="flex flex-col">
            <KV label="Event ID" onFilter={onFilter} term={formatTerm('id', e.id)} value={e.id} />
            <KV copy={false} label="Environment" mono={false} onFilter={onFilter} term={formatTerm('env', e.environment)} value={e.environment} />
            <KV copy={false} label="Source" mono={false} onFilter={onFilter} term={formatTerm('source', e.source ?? '')} value={e.source ?? ''} />
            <KV label="Operation" onFilter={onFilter} term={formatTerm('operation', ctx.operationId)} value={ctx.operationId} />
            <KV label="Parent event" onFilter={onFilter} term={formatTerm('id', ctx.parentEventId)} value={ctx.parentEventId} />
            <KV label="Request" onFilter={onFilter} term={formatTerm('request', ctx.requestId)} value={ctx.requestId} />
            <KV label="Trace" onFilter={onFilter} term={formatTerm('trace', ctx.traceId)} value={ctx.traceId} />
            <KV label="IP" value={ctx.ip} />
            <KV label="User agent" mono={false} value={ctx.userAgent} />
            <KV label="Client" mono={false} onFilter={onFilter} term={client.term} value={client.value} wrap />
            <KV label="Location" mono={false} onFilter={onFilter} term={location.term} value={location.value} wrap />

            <KV copy={false} label="Received" mono={false} value={receivedLine(e)} />
            <KV copy={false} label="Conformance" mono={false} value={`${e.conformance}%`} />
            <KV copy={false} label="SDK" value={e.sdk} />
            <KV copy={false} label="Schema version" mono={false} value={e.schemaVersion ? String(e.schemaVersion) : ''} />
          </dl>
        </Section>

        {attributes.length > 0 ? (
          <Section title="Attributes">
            <AttributeList entries={attributes} key={e.id} onFilter={onFilter} />
          </Section>
        ) : null}

        <Collapsible className="px-5 py-4" defaultOpen={false}>
          {/* min-h-6: the copy button arrives with the detail; the row is already its height, so nothing below moves. */}
          <div className="flex min-h-6 items-center justify-between">
            <CollapsibleTrigger className="group/raw flex items-center gap-1.5 font-medium text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
              <ChevronDownIcon className="-rotate-90 size-3.5 transition-transform group-data-[open]/raw:rotate-0" />
              Raw payload
            </CollapsibleTrigger>
            {detail ? <CopyButton label="Copy JSON" value={JSON.stringify(detail.payload, null, 2)} /> : null}
          </div>
          {detail && roundsLargeNumbers ? (
            <p className="mt-1 text-muted-foreground text-xs">
              This browser may round long numbers here and in Copy JSON. The stored event and the Complete export keep their exact digits.
            </p>
          ) : null}
          <CollapsibleContent className="pt-3">
            {detailError ? (
              <ErrorState error={detailError} onRetry={onRetry} size="sm" title="Could not load the raw payload" />
            ) : detail ? (
              <div className="max-h-[420px] overflow-auto rounded-lg bg-muted/40 p-3">
                <JsonViewer defaultExpandDepth={2} value={detail.payload} />
              </div>
            ) : detailLoading ? (
              <Skeleton className="h-40 w-full" />
            ) : (
              <div className="max-h-[420px] overflow-auto rounded-lg bg-muted/40 p-3">
                <JsonViewer defaultExpandDepth={2} value={e} />
              </div>
            )}
          </CollapsibleContent>
        </Collapsible>
      </div>
    </div>
  );
}

/** The text the actor card's first line shows: the profile link's name or id, else the plain label. */
function actorFirstLine(actor: { id: string; name: string; email: string }, linked: boolean): string {
  if (!actor.id) return unlinkedPartyLabel(actor);
  return linked ? actor.name.trim() || actor.id : personLabel(actor);
}

/** A party's type pill: a long type (up to 64 characters) truncates inside the card, with the whole type as its title. */
function PartyType({ type }: { type: string }) {
  const label = type || 'unknown';
  return (
    <TypePill className="min-w-0 max-w-full">
      <span className="min-w-0 truncate" title={label}>
        {label}
      </span>
    </TypePill>
  );
}

/** The drawer's first line for a party recorded without an id: its name or email as plain text; the type pill below says what it is. */
function PartyWithoutId({ party }: { party: { name?: string; email?: string } }) {
  const label = unlinkedPartyLabel(party);
  return label ? (
    <bdi className="truncate text-sm" title="Recorded without an ID">
      {label}
    </bdi>
  ) : (
    <span className="text-muted-foreground text-sm">No ID recorded</span>
  );
}
