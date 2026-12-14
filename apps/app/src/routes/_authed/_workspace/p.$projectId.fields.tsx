import { TypePill } from '@logbird/ui/components/badges';
import { Panel } from '@logbird/ui/components/page-header';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { Input } from '@logbird/ui/components/ui/input';
import { SegmentedControl, SegmentedControlItem } from '@logbird/ui/components/ui/segmented-control';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { cn } from '@logbird/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { CheckIcon, ListTreeIcon, MinusIcon, SearchIcon, XIcon } from 'lucide-react';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { Timestamp } from '@/components/timestamp';
import { awaiting, current } from '@/lib/api/current';
import { fieldsQuery } from '@/lib/api/queries';
import { coverageLabel, fieldCoverage } from '@/lib/field-coverage';
import { formatCompact, pluralize } from '@/lib/format';
import { placeholderKeys } from '@/lib/placeholders';
import { DEFAULT_RANGE, isValidRange } from '@/lib/range';
import { useConsoleZone } from '@/lib/time-zone';
import { useRange } from '@/lib/use-range';

export const Route = createFileRoute('/_authed/_workspace/p/$projectId/fields')({
  validateSearch: z.object({ kind: z.enum(['all', 'core', 'attribute']).optional() }),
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
    <Panel title="Recommended fields" actions={<span className="text-muted-foreground text-xs">Coverage by event</span>}>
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

function Conformance({ avg, projectId, eventCount }: { avg: number; projectId: string; eventCount?: number }) {
  return (
    <Panel
      title="Conformance"
      actions={eventCount !== undefined ? <span className="text-muted-foreground text-xs tabular-nums">{pluralize(eventCount, 'event')}</span> : null}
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
              strokeLinecap="round"
              strokeWidth="3.5"
            />
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <span className="font-semibold text-lg tabular-nums">{coverageLabel(avg / 100)}</span>
            <span className="text-[10px] text-muted-foreground uppercase tracking-wider">average</span>
          </div>
        </div>
        <div className="flex flex-col gap-2 text-sm">
          <p>Each event earns a score for the nine recommended fields it includes. A low score never blocks delivery.</p>
          <Link className="text-brand underline underline-offset-2" hash="envelope" params={{ projectId }} to="/p/$projectId/setup">
            Review the envelope
          </Link>
        </div>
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

function FieldsPage() {
  useConsoleZone(); // Range labels and times read the console zone: re-render when the reader switches it.
  const { projectId } = Route.useParams();
  const { kind = 'all' } = Route.useSearch();
  const navigate = Route.useNavigate();
  const { range } = useRange();
  const fields = useQuery(fieldsQuery(projectId, range));
  // Another range's coverage never shows under this range's label.
  const fieldsData = current(fields);
  const fieldsLoading = awaiting(fields);
  const [filter, setFilter] = useState('');

  const summary = fieldCoverage(fieldsData);
  const term = filter.trim().toLowerCase();
  const rows = summary.rows.filter((f) => (kind === 'all' || f.kind === kind) && f.key.toLowerCase().includes(term));
  return (
    <div className="flex flex-col gap-5 p-4 sm:p-6">
      <div className="flex flex-col gap-1">
        <h1 className="font-semibold text-xl tracking-tight">Fields</h1>
        <p className="text-muted-foreground text-sm">
          See how often each field appears in the selected time range. Select a linked field to explore its events.
        </p>
      </div>

      {fieldsLoading ? (
        <Skeleton className="h-52 rounded-xl" />
      ) : fieldsData && fieldsData.eventCount !== 0 ? (
        <div className="grid gap-3 xl:grid-cols-[minmax(320px,1fr)_minmax(0,2fr)]">
          <Conformance avg={fieldsData.avgConformance} projectId={projectId} eventCount={fieldsData.eventCount} />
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
              onClick={() => navigate({ search: (prev) => ({ ...prev, kind: value }), replace: true })}
            >
              {label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <output className="text-muted-foreground text-xs tabular-nums sm:ms-auto">{fieldsData ? pluralize(rows.length, 'field') : null}</output>
        <FieldFilter filter={filter} setFilter={setFilter} />
      </div>

      <div className="overflow-hidden rounded-xl border bg-card shadow-xs">
        <div className="hidden grid-cols-[minmax(0,1.3fr)_90px_minmax(0,1fr)_80px_minmax(0,1.6fr)_100px] gap-3 border-b bg-muted/30 px-4 py-2 text-[11px] text-muted-foreground uppercase tracking-wider md:grid">
          <span>Field</span>
          <span>Kind</span>
          <span>Coverage</span>
          <span className="text-end">Distinct</span>
          <span>Samples</span>
          <span>Last seen</span>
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
          <FieldRows rows={rows} projectId={projectId} />
        )}
      </div>
    </div>
  );
}

function FieldRows({ rows, projectId }: { rows: ReturnType<typeof fieldCoverage>['rows']; projectId: string }) {
  return (
    <ul className="divide-y">
      {rows.map((f) => {
        const q = presenceQuery(f.key);
        return (
          <li
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-2.5 text-[13px] md:grid-cols-[minmax(0,1.3fr)_90px_minmax(0,1fr)_80px_minmax(0,1.6fr)_100px]"
            key={f.key}
          >
            {q ? (
              <Link
                className="truncate font-mono text-[12.5px] hover:underline"
                params={{ projectId }}
                search={(prev) => ({ range: prev.range, q })}
                to="/p/$projectId/events"
              >
                {f.key}
              </Link>
            ) : (
              <span className="truncate font-mono text-[12.5px]">{f.key}</span>
            )}
            <span>
              <TypePill tone={f.kind === 'core' ? 'brand' : 'neutral'}>{f.kind === 'core' ? 'envelope' : 'attribute'}</TypePill>
            </span>
            <span className="flex items-center gap-2 max-md:col-span-2">
              <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                <span
                  className={cn(
                    'block h-full rounded-full',
                    f.coverage >= 0.9 ? 'bg-outcome-success' : f.coverage >= 0.5 ? 'bg-brand' : 'bg-outcome-denied',
                  )}
                  style={{ width: `${Math.min(1, f.coverage) * 100}%` }}
                />
              </span>
              <span className="w-14 text-end text-muted-foreground text-xs tabular-nums">{coverageLabel(f.coverage)}</span>
            </span>
            <span className="hidden text-end text-muted-foreground tabular-nums md:block">{formatCompact(f.distinctApprox)}</span>
            <span className="hidden min-w-0 gap-1 overflow-hidden md:flex">
              {f.samples.slice(0, 3).map((s) => (
                <span className="max-w-40 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground" key={s} title={s}>
                  {s}
                </span>
              ))}
            </span>
            <Timestamp className="hidden text-muted-foreground text-xs md:block" fallback="never" format="relative" iso={f.lastSeen} />
          </li>
        );
      })}
    </ul>
  );
}
