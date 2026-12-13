import { type AuditEvent, type EventDetail, encodeRecordPair, formatRecordTerm } from '@logbird/contracts';
import { OutcomeBadge, OutcomeDot, SeverityBadge, TypePill } from '@logbird/ui/components/badges';
import { CopyButton, CopyValue } from '@logbird/ui/components/copy-button';
import { EntityAvatar, EntityChip } from '@logbird/ui/components/entity-chip';
import { JsonViewer } from '@logbird/ui/components/json-viewer';
import { StableText } from '@logbird/ui/components/stable-text';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Alert, AlertDescription } from '@logbird/ui/components/ui/alert';
import { Button } from '@logbird/ui/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@logbird/ui/components/ui/collapsible';
import { Kbd } from '@logbird/ui/components/ui/kbd';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@logbird/ui/components/ui/sheet';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@logbird/ui/components/ui/tooltip';
import { useCopy } from '@logbird/ui/hooks/use-copy';
import { SUPPORT_SURFACE } from '@logbird/ui/lib/tones';
import { cn } from '@logbird/ui/lib/utils';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
import { eventQuery, oldestStoredQuery, operationQuery } from '@/lib/api/queries';
import { CHANGE_VALUE_WRAP, changeFieldLabel } from '@/lib/change-values';
import { targetEntityId, typeIcon } from '@/lib/entities';
import {
  actorAttributeHint,
  causedCount,
  directChildren,
  eventSentence,
  outcomeWasSent,
  parentActor,
  personLabel,
  roundsLargeNumbers,
  unlinkedPartyLabel,
} from '@/lib/events';
import { formatDuration, formatNumber, formatTimeMs } from '@/lib/format';
import { ingestCuts } from '@/lib/ingest-cuts';
import { andQuery, formatTerm } from '@/lib/query-language';
import { admittedRange } from '@/lib/range';
import { eventCurl } from '@/lib/snippets';
import { useConsoleZone } from '@/lib/time-zone';
import { ChangeValue } from './change-value';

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
            detail={detail.data}
            detailError={detail.isError ? detail.error : null}
            detailLoading={fetchDetail && detail.isPending}
            detailFetching={detail.isFetching}
            detailUpdatedAt={detail.dataUpdatedAt}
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

function Section({ title, children, actions, className }: { title: string; children: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <section className={cn('flex flex-col gap-2.5 border-b px-5 py-4 last:border-b-0', className)}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium text-[11px] text-muted-foreground uppercase tracking-wider">{title}</h3>
        {actions}
      </div>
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

/** Events can touch dozens of records; the drawer shows the first few and expands on request. */
const TARGET_PREVIEW = 5;

function TargetList({ targets, projectId, onFilter }: { targets: AuditEvent['targets']; projectId?: string; onFilter?: (term: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? targets : targets.slice(0, TARGET_PREVIEW);
  const hidden = targets.length - visible.length;
  return (
    <ul className="flex flex-col divide-y rounded-lg border">
      {visible.map((t) => (
        <li className="group/kv flex items-center gap-2 px-3 py-2" key={encodeRecordPair(t.type, t.id)}>
          <EntityAvatar icon={typeIcon('target', t.type)} id={targetEntityId(t.type, t.id)} name={t.name || t.id} size="md" square />
          <div className="flex min-w-0 flex-1 flex-col">
            {projectId ? (
              <EntityProfileLink
                className="truncate font-medium text-sm hover:underline"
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
            <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
              <TypePill>{t.type}</TypePill>
              <span className="truncate font-mono">{t.id}</span>
            </span>
          </div>
          <FilterButton onFilter={onFilter} term={formatRecordTerm(t.type, t.id)} />
          {projectId ? (
            <Button
              aria-label={`Follow ${t.name || t.id}`}
              render={
                <Link
                  params={{ projectId, entityId: targetEntityId(t.type, t.id) }}
                  search={{ targetType: t.type }}
                  to="/p/$projectId/records/$entityId"
                />
              }
              size="icon-xs"
              variant="ghost"
            >
              <ArrowRightIcon />
            </Button>
          ) : null}
        </li>
      ))}
      {targets.length > TARGET_PREVIEW ? (
        <li>
          <Button
            aria-expanded={expanded}
            className="w-full justify-start rounded-none rounded-b-lg px-3 text-muted-foreground"
            onClick={() => setExpanded((v) => !v)}
            size="sm"
            variant="ghost"
          >
            <ChevronDownIcon className={cn('transition-transform', expanded && 'rotate-180')} />
            {expanded ? 'Show fewer' : `Show ${hidden} more`}
          </Button>
        </li>
      ) : null}
    </ul>
  );
}

/** The drawer lists at most this many direct children; the operation page shows the full tree. */
const CHILD_PREVIEW = 5;
/** Above this many events the drawer does not load the whole operation just to list children. */
const CHILD_LOOKUP_MAX_OPERATION = 1000;

/** Indent per causation level, capped so a deep chain stays readable in a narrow drawer. */
const causationIndent = (depth: number) => Math.min(depth, 6) * 14;

interface Children {
  /** How many events this event caused: the stored count, or more when a fresher operation already shows more. */
  total: number;
  /** The two reads disagree and are being rechecked: show neither the count nor the rows until they settle. */
  disputed: boolean;
  /** Up to CHILD_PREVIEW direct children, oldest first (empty when they could not be read from the operation). */
  shown: AuditEvent[];
  loading: boolean;
}

/**
 * Direct children of an event (events whose `context.parentEventId` is this event). The count comes from the event
 * detail (every stored child, in any operation); the list is read from the event's operation, which the operation
 * page shares through the cache. The operation's rows are a subset of the count (children elsewhere are reached by
 * "View all"), so fewer rows than the count is normal. Only more rows than the count means one cached side is stale:
 * then the older side is refreshed, once per side for that disagreement, after which the larger number stands.
 */
function useChildren(
  detail: EventDetail | undefined,
  detailSync: { updatedAt: number; fetching: boolean },
  e: AuditEvent,
  projectId: string | undefined,
): Children {
  const operationId = e.context.operationId;
  const lookup = Boolean(projectId && detail && operationId) && (detail?.operationSize ?? Number.POSITIVE_INFINITY) <= CHILD_LOOKUP_MAX_OPERATION;
  const op = useQuery({ ...operationQuery(projectId ?? '', operationId ?? ''), enabled: lookup });
  const queryClient = useQueryClient();
  const tried = useRef(new Set<string>());
  const counted = detail ? causedCount(detail, e) : 0;
  // A disabled or failed query may still hold older cached data: only a successful lookup counts.
  const children = lookup && op.isSuccess ? directChildren(op.data, e.id) : [];
  const mismatch = `${e.id}:${counted}:${children.length}`;
  const exceeds = lookup && op.isSuccess && children.length > counted;
  // While a recheck is under way (a disagreement was seen, or a refresh was sent and its answer is still in flight),
  // neither side may be trusted yet.
  const settling = (exceeds || tried.current.size > 0) && (op.isFetching || detailSync.fetching);
  let refresh: 'detail' | 'operation' | null = null;
  if (exceeds && !settling) {
    const older = op.dataUpdatedAt >= detailSync.updatedAt ? 'detail' : 'operation';
    const other = older === 'detail' ? 'operation' : 'detail';
    if (!tried.current.has(`${mismatch}:${older}`)) refresh = older;
    else if (!tried.current.has(`${mismatch}:${other}`)) refresh = other;
  }
  // Attempts belong to one disagreement: once settled reads agree again (or another event opens), start afresh.
  const consistent = lookup && op.isSuccess && !op.isFetching && !detailSync.fetching && !exceeds;
  useEffect(() => {
    if (consistent) tried.current.clear();
  }, [consistent]);
  // the event id is the trigger, not a value read inside.
  useEffect(() => {
    tried.current.clear();
  }, [e.id]);
  useEffect(() => {
    if (!(refresh && projectId)) return;
    tried.current.add(`${mismatch}:${refresh}`);
    const queryKey = refresh === 'detail' ? eventQuery(projectId, e.id).queryKey : operationQuery(projectId, operationId ?? '').queryKey;
    queryClient.invalidateQueries({ queryKey });
  }, [refresh, mismatch, queryClient, projectId, e.id, operationId]);
  const accepted = lookup && op.isSuccess && !refresh && !settling;
  return {
    disputed: Boolean(refresh) || settling,
    total: accepted ? Math.max(counted, children.length) : counted,
    shown: accepted ? children.slice(0, CHILD_PREVIEW) : [],
    loading: lookup && (op.isPending || Boolean(refresh) || settling),
  };
}

function ChildEvents({ caused: c, event: e, projectId, indent }: { caused: Children; event: AuditEvent; projectId: string; indent: number }) {
  const { total, shown, loading } = c;
  const needsLink = !loading && total > shown.length;
  // Only needed for the "View all" search, once the preview has settled: how far back the project still holds rows.
  const oldest = useQuery({ ...oldestStoredQuery(projectId), enabled: needsLink });
  return (
    <>
      {loading ? (
        <li aria-live="polite" className="py-[3px]" style={{ paddingInlineStart: indent }}>
          <span className="sr-only">Loading the events this event caused</span>
          <span aria-hidden className="flex flex-col gap-1.5">
            {Array.from({ length: Math.min(total, CHILD_PREVIEW) }, (_, i) => (
              // fixed-length skeleton rows.
              <Skeleton className="h-4 w-3/4" key={i} />
            ))}
          </span>
        </li>
      ) : (
        shown.map((child) => (
          <li className="flex items-center gap-2 text-[13px]" key={child.id} style={{ paddingInlineStart: indent }}>
            <OutcomeDot outcome={child.outcome} />
            <Link
              className="min-w-0 truncate py-[3px] hover:underline"
              params={{ projectId }}
              search={(prev) => ({ ...prev, ev: child.id })}
              to="/p/$projectId/events"
            >
              <span className="sr-only">{child.outcome}: </span>
              <bdi dir="auto">{eventSentence(child)}</bdi>
            </Link>
            <Timestamp className="shrink-0 font-mono text-[11px] text-muted-foreground" format="ms" iso={child.timestamp} />
          </li>
        ))
      )}
      {needsLink ? (
        <li className="flex items-center gap-2 pt-1 text-xs" style={{ paddingInlineStart: indent }}>
          <Link
            className="inline-flex items-center gap-1 font-medium text-brand hover:underline"
            params={{ projectId }}
            // Every child, whatever its operation or timestamp: an exact parent search over every timestamp ingest
            // admits, reaching further back when the project still stores older rows. A self-parented event is left
            // out of its own search. The oldest-row lookup only widens the window; the link never waits on it.
            search={{
              range: admittedRange(Date.now(), oldest.data),
              q: andQuery(formatTerm('parent', e.id), e.context.parentEventId === e.id ? formatTerm('id', e.id, true) : ''),
            }}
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

function FilterButton({ term, onFilter }: { term: string; onFilter?: (term: string) => void }) {
  if (!onFilter) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-label={`Filter by ${term}`}
            className="text-muted-foreground opacity-0 group-hover/kv:opacity-100 focus-visible:opacity-100"
            onClick={() => onFilter(term)}
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <FilterIcon />
      </TooltipTrigger>
      <TooltipContent>
        Filter <span className="font-mono">{term}</span>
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

/** "20:04:49.796 (1 m 1 s after it happened · 61,002 ms)": rounded for reading, exact beside it once past a second. */
function receivedLine(e: Pick<AuditEvent, 'receivedAt' | 'timestamp'>): string {
  const ms = receivedAfterMs(e);
  const exact = ms >= 1000 ? ` · ${formatNumber(ms)} ms` : '';
  return `${formatTimeMs(e.receivedAt)} (${formatDuration(ms)} after it happened${exact})`;
}

function KV({
  label,
  value,
  mono = true,
  term,
  onFilter,
  copy = true,
  wrap = false,
  title,
}: {
  label: string;
  value: string;
  mono?: boolean;
  term?: string;
  onFilter?: (t: string) => void;
  copy?: boolean;
  wrap?: boolean;
  /** The exact value behind a rounded one, on hover (non-copy values only). */
  title?: string;
}) {
  if (!value) return null;
  return (
    <div className="group/kv grid min-h-7 grid-cols-[120px_1fr_auto] items-center gap-3 text-[13px]">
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
            <span className={cn(mono ? 'break-all font-mono text-[12px]' : '[overflow-wrap:anywhere]')} title={title}>
              {value}
            </span>
          )}
        </span>
        <span className="flex items-center">{term ? <FilterButton onFilter={onFilter} term={term} /> : null}</span>
      </dd>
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
    <div className={cn('flex min-w-0 flex-col gap-2 overflow-hidden rounded-lg border p-3', tone === 'support' ? SUPPORT_SURFACE : 'bg-muted/25')}>
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        {icon}
        <span className="font-medium text-foreground/80 uppercase tracking-wider">{label}</span>
        <span className="truncate">· {hint}</span>
      </div>
      {children}
    </div>
  );
}

function EventDetailBody({
  event: e,
  detail,
  detailLoading,
  detailUpdatedAt,
  detailFetching,
  detailError,
  projectId,
  onPrev,
  onNext,
  onFilter,
  onRetry,
}: {
  event: AuditEvent;
  detail: EventDetail | undefined;
  detailLoading: boolean;
  /** When the detail was fetched, and whether it is refetching: the child list is reconciled against it. */
  detailUpdatedAt: number;
  detailFetching: boolean;
  detailError: unknown;
  projectId?: string;
  onPrev?: () => void;
  onNext?: () => void;
  onFilter?: (term: string) => void;
  onRetry: () => void;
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
  const attributes = Object.entries(e.attributes).sort(([a], [b]) => a.localeCompare(b));
  const ctx = e.context;
  const client = [
    [ctx.client?.browser?.name, ctx.client?.browser?.version].filter(Boolean).join(' '),
    [ctx.client?.os?.name, ctx.client?.os?.version].filter(Boolean).join(' '),
    ctx.client?.device,
  ]
    .filter(Boolean)
    .join(' · ');
  const location = [ctx.geo?.country, ctx.geo?.region, ctx.geo?.city].filter(Boolean).join(' · ');
  const caused = useChildren(detail, { updatedAt: detailUpdatedAt, fetching: detailFetching }, e, projectId);
  const depth = detail?.parents.length ?? 0;
  // Shown only when the raw payload below shows the payload (no error) and it confirms the counts.
  const cuts = ingestCuts(e, detailError ? undefined : detail?.payload);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex flex-col gap-3 border-b px-5 pt-4 pb-4">
        <div className="flex items-center gap-1 pe-10">
          <Button aria-label="Previous event" className="pointer-coarse:size-11" disabled={!onPrev} onClick={onPrev} size="icon-xs" variant="ghost">
            <ChevronLeftIcon />
          </Button>
          <Button aria-label="Next event" className="pointer-coarse:size-11" disabled={!onNext} onClick={onNext} size="icon-xs" variant="ghost">
            <ChevronRightIcon />
          </Button>
          <span className="ms-1 hidden items-center gap-1 text-[11px] text-muted-foreground sm:flex">
            <Kbd>k</Kbd>
            <Kbd>j</Kbd> to move · <Kbd>esc</Kbd> to close
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {outcomeWasSent(detail?.payload) === false ? <OutcomeNotSent stored={e.outcome} /> : <OutcomeBadge outcome={e.outcome} />}
          <SeverityBadge severity={e.severity} />
          <TypePill>{e.environment}</TypePill>
          {e.source ? <TypePill tone="brand">via {e.source}</TypePill> : null}
        </div>
        {/* Keyed by event: the next event starts clamped, even when its sentence is the same. */}
        <ClampedTitle key={e.id} text={eventSentence(e)} />
        <SheetDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
          <ActionName action={e.action} className="text-[12.5px]" />
          <span className="text-muted-foreground">
            <Timestamp format="full" iso={e.timestamp} /> · <Timestamp format="relative" iso={e.timestamp} />
          </span>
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
              View operation{detail?.operationSize ? ` · ${detail.operationSize}` : ''}
            </Button>
          ) : null}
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
                  <bdi className="font-medium">{personLabel(e.actor) || 'an unknown customer'}</bdi>. The actor is whose account it was; the support
                  agent was at the keyboard.
                </span>
              </AlertDescription>
            </Alert>
          ) : null}
          <div className={cn('grid gap-2', e.impersonator ? 'sm:grid-cols-3' : 'sm:grid-cols-2')}>
            <PartyCard hint={e.impersonator ? 'whose account' : 'who caused it'} icon={<UserIcon className="size-3" />} label="Actor">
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
            <PartyCard hint="who performed it" icon={<CogIcon className="size-3" />} label="Executor">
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
                    {e.executor.jobId ? <span className="font-mono">job {e.executor.jobId}</span> : null}
                    {e.executor.attempt > 0 ? (
                      <TypePill tone={e.executor.attempt > 1 ? 'warning' : 'neutral'}>attempt {e.executor.attempt}</TypePill>
                    ) : null}
                  </span>
                </div>
              ) : (
                <NotRecorded />
              )}
            </PartyCard>
            {e.impersonator ? (
              <PartyCard hint="at the keyboard" icon={<VenetianMaskIcon className="size-3 text-support" />} label="Support" tone="support">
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
            <div className="group/kv flex items-center justify-between gap-2 rounded-lg border bg-muted/25 px-3 py-2">
              <div className="flex min-w-0 items-center gap-2 text-sm">
                <span className="text-[11px] text-muted-foreground uppercase tracking-wider">Tenant</span>
                {projectId ? <EntityLink id={e.tenant.id} kind="tenant" name={e.tenant.name} projectId={projectId} /> : <span>{e.tenant.name}</span>}
                <span className="hidden truncate font-mono text-muted-foreground text-xs sm:inline">{e.tenant.id}</span>
              </div>
              <FilterButton onFilter={onFilter} term={formatTerm('tenant', e.tenant.id)} />
            </div>
          ) : null}
        </Section>

        {e.targets.length > 0 || cuts.targets ? (
          <Section title={cuts.targets ? `Targets · ${cuts.targets.indexed} of ${cuts.targets.sent}` : `Targets · ${e.targets.length}`}>
            {cuts.targets ? (
              <CutNote>
                {formatNumber(cuts.targets.indexed)} of {formatNumber(cuts.targets.sent)} targets indexed: only those find this event by record. The
                raw payload below has all {formatNumber(cuts.targets.sent)}.
              </CutNote>
            ) : null}
            <TargetList key={e.id} onFilter={onFilter} projectId={projectId} targets={e.targets} />
          </Section>
        ) : null}

        {e.changes.length > 0 || cuts.changes ? (
          <Section title={cuts.changes ? `Changes · ${cuts.changes.indexed} of ${cuts.changes.sent}` : `Changes · ${e.changes.length}`}>
            {cuts.changes ? (
              <CutNote>
                {formatNumber(cuts.changes.indexed)} of {formatNumber(cuts.changes.sent)} changes indexed and shown here; the raw payload below has
                them all.
              </CutNote>
            ) : null}
            {cuts.changeFields ? (
              <CutNote>
                {cuts.changeFields === 1 ? '1 field name is' : `${formatNumber(cuts.changeFields)} field names are`} cut to at most 256 characters
                here; the raw payload below has {cuts.changeFields === 1 ? 'it' : 'them'} whole.
              </CutNote>
            ) : null}
            <div className="overflow-hidden rounded-lg border">
              <table className="w-full table-fixed text-[13px]">
                <thead className="bg-muted/40 text-[11px] text-muted-foreground">
                  <tr>
                    <th className="w-1/4 px-3 py-1.5 text-start font-medium">Field</th>
                    <th className="w-3/8 px-3 py-1.5 text-start font-medium">Before</th>
                    <th className="w-3/8 px-3 py-1.5 text-start font-medium">After</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {e.changes.map((c, index) => (
                    // the event's change list is positional and can repeat field names
                    <tr key={`${index}:${c.field}`}>
                      <td className="px-3 py-2 align-top font-mono text-[12px] [overflow-wrap:anywhere]">{changeFieldLabel(c.field)}</td>
                      <td className="px-3 py-2 align-top">
                        <ChangeValue before kind={c.beforeKind} text={c.before} />
                      </td>
                      <td className="px-3 py-2 align-top">
                        <ChangeValue kind={c.afterKind} text={c.after} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
        ) : null}

        {ctx.parentEventId || ctx.operationId || caused.total > 0 || caused.disputed ? (
          <Section title="Causation">
            {detailLoading ? (
              <Skeleton className="h-8 w-full" />
            ) : (
              <ol aria-label="Causation chain" className="flex flex-col">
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
                  {caused.disputed ? (
                    <span className="shrink-0 font-normal text-muted-foreground text-xs">checking what it caused…</span>
                  ) : caused.total > 0 ? (
                    <span className="shrink-0 font-normal text-muted-foreground text-xs">
                      caused {caused.total} event{caused.total === 1 ? '' : 's'}
                    </span>
                  ) : null}
                </li>
                {(caused.total > 0 || caused.disputed) && projectId ? (
                  <ChildEvents caused={caused} event={e} indent={causationIndent(depth + 1)} projectId={projectId} />
                ) : null}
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
            <KV label="Event id" onFilter={onFilter} term={formatTerm('id', e.id)} value={e.id} />
            <KV label="Operation" onFilter={onFilter} term={formatTerm('operation', ctx.operationId)} value={ctx.operationId} />
            <KV label="Parent event" onFilter={onFilter} term={formatTerm('id', ctx.parentEventId)} value={ctx.parentEventId} />
            <KV label="Request" onFilter={onFilter} term={formatTerm('request', ctx.requestId)} value={ctx.requestId} />
            <KV label="Trace" onFilter={onFilter} term={formatTerm('trace', ctx.traceId)} value={ctx.traceId} />
            <KV label="IP" value={ctx.ip} />
            <KV label="User agent" mono={false} value={ctx.userAgent} />
            <KV label="Client" mono={false} value={client} wrap />
            <KV label="Location" mono={false} value={location} wrap />
            {/* "1 m 1 s after", not "61002 ms after": the delay reads at a glance, and the exact milliseconds follow it in
                plain text for keyboard, touch and screen-reader users alike. */}
            <KV copy={false} label="Received" mono={false} value={receivedLine(e)} />
            <KV copy={false} label="Conformance" mono={false} value={`${e.conformance}% of the recommended envelope`} />
            <KV copy={false} label="SDK" value={[e.sdk, e.schemaVersion ? `schema v${e.schemaVersion}` : ''].filter(Boolean).join(' · ')} />
          </dl>
        </Section>

        {attributes.length > 0 ? (
          <Section title={`Attributes · ${attributes.length}`}>
            <dl className="flex flex-col">
              {attributes.map(([k, v]) => (
                <KV key={k} label={k} onFilter={onFilter} term={formatTerm(`attr.${k}`, v)} value={v} />
              ))}
            </dl>
          </Section>
        ) : null}

        <Collapsible className="border-b px-5 py-4" defaultOpen={false}>
          {/* min-h-6: the copy button arrives with the detail; the row is already its height, so nothing below moves. */}
          <div className="flex min-h-6 items-center justify-between">
            <CollapsibleTrigger className="group/raw flex items-center gap-1.5 font-medium text-[11px] text-muted-foreground uppercase tracking-wider outline-none hover:text-foreground">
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
              <div className="max-h-[420px] overflow-auto rounded-lg border bg-muted/30 p-3">
                <JsonViewer defaultExpandDepth={2} value={detail.payload} />
              </div>
            ) : detailLoading ? (
              <Skeleton className="h-40 w-full" />
            ) : (
              <div className="max-h-[420px] overflow-auto rounded-lg border bg-muted/30 p-3">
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
