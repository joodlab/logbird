import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { Checkbox } from '@logbird/ui/components/ui/checkbox';
import { SegmentedControl, SegmentedControlItem } from '@logbird/ui/components/ui/segmented-control';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { cn } from '@logbird/ui/lib/utils';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ChevronRightIcon } from 'lucide-react';
import { Timestamp } from '@/components/timestamp';
import { casesQuery } from '@/lib/api/cases';
import { shownDimmed } from '@/lib/api/current';
import { placeholderKeys } from '@/lib/placeholders';
import type { CasesSearch } from './case-copy';
import { CasesLink } from './parts';

const STATUSES = [
  { value: undefined, label: 'Open' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'all', label: 'All' },
] as const;

/** The cases this person may open. A case that is not shared with them is not listed, and its link answers "not found". */
export function CaseList({
  projectId,
  search,
  onFilter,
  onOpenCase,
}: {
  projectId: string;
  search: CasesSearch;
  onFilter: (patch: Pick<CasesSearch, 'status' | 'mine'>) => void;
  onOpenCase: () => void;
}) {
  const list = useInfiniteQuery(
    casesQuery(projectId, {
      ...(search.status === 'all' ? {} : { status: search.status ?? 'open' }),
      ...(search.mine ? { assignedToMe: true } : {}),
    }),
  );
  // While another filter loads, the rows of the previous one stay, dimmed.
  const rows = shownDimmed(list)?.pages.flatMap((page) => page.data) ?? [];
  const updating = list.isPlaceholderData;
  const filtered = Boolean(search.status || search.mine);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <SegmentedControl aria-label="Status" size="sm">
          {STATUSES.map((status) => (
            <SegmentedControlItem
              active={search.status === status.value}
              key={status.label}
              onClick={() => onFilter({ status: status.value, mine: search.mine })}
            >
              {status.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        {/* oxlint-disable-next-line jsx-a11y/label-has-associated-control -- the UI SDK checkbox inside is the control */}
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={Boolean(search.mine)}
            onCheckedChange={(checked) => onFilter({ status: search.status, mine: checked === true || undefined })}
          />
          Assigned to me
        </label>
      </div>
      {list.isPending || (updating && rows.length === 0) ? (
        <div className="flex flex-col gap-px overflow-hidden rounded-xl border bg-card p-2 shadow-xs">
          {placeholderKeys(6).map((key) => (
            <Skeleton className="h-12 w-full" key={key} />
          ))}
        </div>
      ) : list.isError ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} title="Could not load cases" />
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-dashed">
          {filtered ? (
            <EmptyState size="sm" title="No cases match these filters">
              <Button onClick={() => onFilter({})} size="sm" variant="outline">
                Show open cases
              </Button>
            </EmptyState>
          ) : (
            <EmptyState description="A case keeps one customer investigation with its ticket and the events that explain it." title="No open cases">
              <Button onClick={onOpenCase} size="sm" variant="outline">
                Open case
              </Button>
            </EmptyState>
          )}
        </div>
      ) : (
        <>
          <ul
            aria-busy={updating || undefined}
            className={cn('divide-y overflow-hidden rounded-xl border bg-card shadow-xs transition-opacity', updating && 'opacity-60')}
            data-testid="case-list"
          >
            {rows.map((row) => (
              <li key={row.id}>
                <CasesLink
                  className="flex items-center gap-3 px-4 py-3 outline-none hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  projectId={projectId}
                  search={{ case: row.id, eventId: search.eventId }}
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-sm">{row.title}</span>
                    <span className="flex min-w-0 flex-wrap gap-x-3 text-muted-foreground text-xs">
                      <span className="truncate font-mono">{row.tenantId}</span>
                      <span>{row.environment}</span>
                      {row.ticketRef ? <span className="font-mono">{row.ticketRef}</span> : null}
                      {search.status === 'all' && row.status === 'resolved' ? <span>Resolved</span> : null}
                    </span>
                  </span>
                  {row.assignee ? <span className="hidden max-w-40 truncate text-muted-foreground text-sm sm:block">{row.assignee.name}</span> : null}
                  <Timestamp className="hidden w-24 shrink-0 text-end text-muted-foreground text-xs sm:block" format="relative" iso={row.updatedAt} />
                  <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                </CasesLink>
              </li>
            ))}
          </ul>
          {list.hasNextPage ? (
            <Button className="self-start" loading={list.isFetchingNextPage} onClick={() => list.fetchNextPage()} size="sm" variant="outline">
              Show more
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}
