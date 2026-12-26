import { Panel } from '@logbird/ui/components/page-header';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { Input } from '@logbird/ui/components/ui/input';
import { SegmentedControl, SegmentedControlItem } from '@logbird/ui/components/ui/segmented-control';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@logbird/ui/components/ui/tooltip';
import { cn } from '@logbird/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link, useRouter, useRouterState } from '@tanstack/react-router';
import { CheckIcon, ChevronRightIcon, InfoIcon, ListTreeIcon, MinusIcon, SearchIcon, XIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { Timestamp } from '@/components/timestamp';
import { awaiting, current } from '@/lib/api/current';
import { fieldsQuery } from '@/lib/api/queries';
import { coverageLabel, fieldCoverage } from '@/lib/field-coverage';
import { formatCompact, formatNumber, pluralize } from '@/lib/format';
import { placeholderKeys } from '@/lib/placeholders';
import { DEFAULT_RANGE, isValidRange } from '@/lib/range';
import { createSearchCommitter } from '@/lib/search-committer';
import { useConsoleZone } from '@/lib/time-zone';
import { useRange } from '@/lib/use-range';

export const Route = createFileRoute('/_authed/_workspace/p/$projectId/fields')({
  validateSearch: z.object({
    kind: z.enum(['all', 'core', 'attribute']).optional().catch(undefined),
    /** Part of a field name. */
    q: z.string().optional().catch(undefined),
  }),
  staticData: { crumb: 'Fields', range: true },
  loaderDeps: ({ search }) => ({ range: search.range }),
  loader: ({ context, params, deps }) => {
    context.queryClient.prefetchQuery(fieldsQuery(params.projectId, deps.range && isValidRange(deps.range) ? deps.range : DEFAULT_RANGE));
  },
  head: () => ({ meta: [{ title: 'Fields · Logbird' }] }),
  component: FieldsPage,
});

const CONFORMANCE_CHECKS = [
  ['occurredAt', 'Time supplied by the sender'],
  ['actor.id', 'Who caused it'],
  ['actor.type', 'Kind of actor'],
  ['outcome', 'Result of the action'],
  ['target', 'Record with an ID'],
  ['tenant', 'Customer account'],
  ['executor.type', 'What ran the action'],
  ['context.operationId', 'Operation or request ID'],
  ['description', 'Human-readable summary'],
] as const;

function RecommendedFields({ summary }: { summary: ReturnType<typeof fieldCoverage> }) {
  return (
    <Panel title="Recommended fields" actions={<span className="text-muted-foreground text-xs">Share of events</span>}>
      <ul className="grid gap-x-5 gap-y-3 p-4 sm:grid-cols-2 xl:grid-cols-3">
        {CONFORMANCE_CHECKS.map(([key, hint]) => {
          const share = summary.shares.get(key);
          const lowerBound = key === 'context.operationId' && summary.lowerBound;
          const good = share !== undefined && share >= 0.9;
          const unknown = share === undefined || (lowerBound && !good);
          const Icon = unknown ? MinusIcon : good ? CheckIcon : XIcon;
          return (
            <li className="min-w-0" key={key}>
              <div className="flex items-center gap-1.5">
                <Icon
                  aria-hidden
                  className={cn('size-3.5 shrink-0', unknown ? 'text-muted-foreground' : good ? 'text-outcome-success' : 'text-outcome-denied')}
                />
                <span className="font-mono text-xs">{key === 'target' ? 'targets' : key === 'tenant' ? 'tenant.id' : key}</span>
                <span className="ms-auto text-end text-xs tabular-nums">
                  {share === undefined ? 'Not measured' : (lowerBound ? 'At least ' : '') + coverageLabel(share)}
                </span>
              </div>
              <p className="ps-5 text-muted-foreground text-xs">{hint}</p>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

/** Map a field key to an explorer query that finds events carrying it. */
function presenceQuery(key: string): string | null {
  if (key.startsWith('attr.')) return `${key}:*`;
  const map: Record<string, string> = {
    'actor.id': 'actor:*',
    'actor.type': 'actor.type:*',
    'tenant.id': 'tenant:*',
    'executor.type': 'executor.type:*',
    'executor.id': 'executor:*',
    source: 'source:*',
    'context.operationId': 'operation:*',
    'context.requestId': 'request:*',
    'context.traceId': 'trace:*',
    'impersonator.id': 'impersonator:*',
    target: 'target:*',
  };
  return map[key] ?? null;
}

function Conformance({ avg, projectId }: { avg: number; projectId: string }) {
  return (
    <Panel
      title="Conformance"
      actions={
        <Tooltip>
          <TooltipTrigger render={<Button aria-label="About conformance" size="icon-xs" variant="ghost" />}>
            <InfoIcon />
          </TooltipTrigger>
          <TooltipContent className="max-w-72">
            The average share of the nine recommended fields that each event includes. A low share never blocks an event.
          </TooltipContent>
        </Tooltip>
      }
    >
      <div className="flex items-center gap-4 p-4">
        <div className="relative size-24 shrink-0">
          <svg aria-hidden className="-rotate-90 size-full" viewBox="0 0 36 36">
            <circle className="stroke-muted" cx="18" cy="18" fill="none" r="15.5" strokeWidth="3.5" />
            <circle
              className="stroke-brand transition-[stroke-dasharray]"
              cx="18"
              cy="18"
              fill="none"
              r="15.5"
              strokeDasharray={`${(avg / 100) * 97.4} 97.4`}

              strokeWidth="3.5"
            />
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <span className="font-semibold text-lg tabular-nums">{coverageLabel(avg / 100)}</span>
            <span className="text-muted-foreground text-xs">average</span>
          </div>
        </div>
        <Link className="text-brand text-sm underline underline-offset-2" hash="envelope" params={{ projectId }} to="/p/$projectId/setup">
          See how to add fields
        </Link>
      </div>
    </Panel>
  );
}

function FieldFilter({ filter, setFilter }: { filter: string; setFilter: (value: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const clearFilter = () => {
    setFilter('');
    input.current?.focus();
  };

  return (
    <div className="relative w-full sm:max-w-xs">
      <SearchIcon className="-translate-y-1/2 pointer-events-none absolute start-3 top-1/2 size-4 text-muted-foreground" />
      <Input
        aria-label="Filter fields"
        className="px-9"
        ref={input}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && filter) clearFilter();
        }}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="Filter fields…"
        size="sm"
        value={filter}
      />
      {filter ? (
        <Button
          aria-label="Clear field filter"
          className="absolute end-1 top-1/2 -translate-y-1/2"
          onClick={clearFilter}
          size="icon-xs"
          variant="ghost"
        >
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

/** The filter box, kept in the URL: typing replaces the current entry after a pause, and Back or a link sets the box. */
function useUrlFilter(): [string, (text: string) => void] {
  const { q = '' } = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const entry = useRouterState({ select: (state) => state.location.state.__TSR_index ?? 0 });
  const [text, setText] = useState(q);
  const [committer] = useState(() =>
    createSearchCommitter({
      wait: 250,
      entry: () => `${router.history.location.state.__TSR_index ?? 0}`,
      commit: (typed) => navigate({ search: (prev) => ({ ...prev, q: typed.trim() || undefined }), replace: true }),
    }),
  );
  const shownEntry = useRef(entry);
  useEffect(() => {
    if (shownEntry.current !== entry) committer.cancel();
    shownEntry.current = entry;
    // Text still being typed wins over its own earlier write.
    if (committer.pending === undefined) setText((typed) => (typed.trim() === q ? typed : q));
  }, [q, entry, committer]);
  useEffect(() => () => committer.cancel(), [committer]);
  return [
    text,
    (typed) => {
      setText(typed);
      committer.edit(typed);
    },
  ];
}

/** Field, kind, coverage, values, samples, last seen, and the arrow of a row that opens its events. */
const FIELD_GRID = 'md:grid-cols-[minmax(0,1.3fr)_80px_72px_72px_minmax(0,1.6fr)_100px_16px]';
const FIELD_PAGE = 50;

function FieldsPage() {
  useConsoleZone(); // Range labels and times read the console zone: re-render when the reader switches it.
  const { projectId } = Route.useParams();
  const { kind = 'all' } = Route.useSearch();
  const navigate = Route.useNavigate();
  const [filter, setFilter] = useUrlFilter();
  const { range } = useRange();
  const fields = useQuery(fieldsQuery(projectId, range));
  // Another range's coverage never shows under this range's label.
  const fieldsData = current(fields);
  const fieldsLoading = awaiting(fields);

  const summary = fieldCoverage(fieldsData);
  const term = filter.trim().toLowerCase();
  const rows = summary.rows.filter((f) => (kind === 'all' || f.kind === kind) && f.key.toLowerCase().includes(term));
  return (
    <div className="flex flex-col gap-5 p-4 sm:p-6">
      <h1 className="font-semibold text-xl tracking-tight">Fields</h1>

      {fieldsLoading ? (
        <Skeleton className="h-52 rounded-xl" />
      ) : fieldsData && fieldsData.eventCount !== 0 ? (
        <div className="grid gap-3 xl:grid-cols-[minmax(320px,1fr)_minmax(0,2fr)]">
          <Conformance avg={fieldsData.avgConformance} projectId={projectId} />
          <RecommendedFields summary={summary} />
        </div>
      ) : null}

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <SegmentedControl aria-label="Field kind" size="sm">
          {(
            [
              ['all', 'All'],
              ['core', 'Envelope'],
              ['attribute', 'Attributes'],
            ] as const
          ).map(([value, label]) => (
            <SegmentedControlItem
              active={kind === value}
              key={value}
              onClick={() => navigate({ search: (prev) => ({ ...prev, kind: value === 'all' ? undefined : value }), replace: true })}
            >
              {label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <output className="sr-only">{fieldsData ? pluralize(rows.length, 'field') : null}</output>
        <FieldFilter filter={filter} setFilter={setFilter} />
      </div>

      <div className="overflow-hidden rounded-xl border bg-card shadow-xs">
        <div className={cn('hidden gap-3 border-b px-4 py-2 font-medium text-muted-foreground text-xs md:grid', FIELD_GRID)}>
          <span>Field</span>
          <span>Kind</span>
          <span className="text-end">Coverage</span>
          <span className="text-end">Values</span>
          <span>Samples</span>
          <span>Last seen</span>
          <span />
        </div>
        {fieldsLoading ? (
          <div className="flex flex-col gap-1 p-2">
            {placeholderKeys(12).map((k) => (
              <Skeleton className="h-9" key={k} />
            ))}
          </div>
        ) : fields.isError ? (
          <ErrorState error={fields.error} onRetry={() => fields.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            description={
              term
                ? 'Try another name or clear the field filter.'
                : kind === 'attribute' && summary.rows.length
                  ? 'These events contain only envelope fields.'
                  : 'Try a wider time range or send an event.'
            }
            icon={ListTreeIcon}
            title={term ? 'No matching fields' : 'No fields'}
          />
        ) : (
          <FieldRows key={`${kind}:${term}`} rows={rows} projectId={projectId} />
        )}
      </div>
    </div>
  );
}

function FieldRows({ rows, projectId }: { rows: ReturnType<typeof fieldCoverage>['rows']; projectId: string }) {
  const [limit, setLimit] = useState(FIELD_PAGE);
  const hidden = rows.length - limit;
  return (
    <>
      <ul className="divide-y">
        {rows.slice(0, limit).map((f) => {
          const q = presenceQuery(f.key);
          return (
            <li
              className={cn(
                'relative grid grid-cols-[minmax(0,1fr)_auto_16px] items-center gap-3 px-4 py-2.5 text-[13px]',
                FIELD_GRID,
                q && 'hover:bg-muted/50',
              )}
              key={f.key}
            >
              {q ? (
                // The link covers its row.
                <Link
                  className="truncate font-mono text-[12.5px] outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
                  params={{ projectId }}
                  search={(prev) => ({ range: prev.range, q })}
                  to="/p/$projectId/events"
                >
                  {f.key}
                </Link>
              ) : (
                <span className="truncate font-mono text-[12.5px]">{f.key}</span>
              )}
              <span className="hidden text-muted-foreground text-xs md:block">{f.kind === 'core' ? 'Envelope' : 'Attribute'}</span>
              <span className="text-end tabular-nums">{coverageLabel(f.coverage)}</span>
              <span className="hidden text-end text-muted-foreground tabular-nums md:block">{formatCompact(f.distinctApprox)}</span>
              <span className="hidden min-w-0 gap-3 overflow-hidden md:flex">
                {f.samples.slice(0, 3).map((s) => (
                  <span className="max-w-40 truncate font-mono text-[11px] text-muted-foreground" key={s}>
                    {s}
                  </span>
                ))}
              </span>
              <Timestamp className="hidden text-muted-foreground text-xs md:block" fallback="never" format="relative" iso={f.lastSeen} />
              {q ? <ChevronRightIcon aria-hidden className="size-4 text-muted-foreground max-md:col-start-3 rtl:rotate-180" /> : null}
            </li>
          );
        })}
      </ul>
      {hidden > 0 ? (
        <Button className="m-2 self-start text-muted-foreground" onClick={() => setLimit((shown) => shown + FIELD_PAGE)} size="sm" variant="ghost">
          Show {formatNumber(Math.min(hidden, FIELD_PAGE))} more
        </Button>
      ) : null}
    </>
  );
}
