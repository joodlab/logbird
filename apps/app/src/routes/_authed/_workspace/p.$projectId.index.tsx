import type { AuditEvent } from '@logbird/contracts';
import { OutcomeDot, SeverityBadge } from '@logbird/ui/components/badges';
import { PageHeader, Panel } from '@logbird/ui/components/page-header';
import { StatCard } from '@logbird/ui/components/stat-card';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { ChevronRightIcon, RadioIcon } from 'lucide-react';
import { ActionName } from '@/components/action-name';
import { AttentionPanel } from '@/components/alerts/attention-panel';
import { OutcomeAreaChart } from '@/components/charts/outcome-area-chart';
import { EntityProfileLink } from '@/components/entity-link';
import { type RankItem, RankList } from '@/components/rank-list';
import { SampleDataBanner } from '@/components/setup/sample-data-banner';
import { SetupChecklistCard } from '@/components/setup/setup-checklist-card';
import { Timestamp } from '@/components/timestamp';
import { alertOverviewQuery, alertRulesQuery } from '@/lib/api/alerts';
import { awaiting, current } from '@/lib/api/current';
import { overviewQuery, projectQuery, projectSetupQuery } from '@/lib/api/queries';
import { eventSentence } from '@/lib/events';
import { delta, formatNumber, formatPercent } from '@/lib/format';
import { outcomeBandQuery, RECENT_PROBLEMS_QUERY } from '@/lib/overview-queries';
import { rateChange } from '@/lib/overview-series';
import { useCan } from '@/lib/permissions';
import { placeholderKeys } from '@/lib/placeholders';
import { formatTerm } from '@/lib/query-language';
import { ALL_RANGE, DEFAULT_RANGE, isValidRange } from '@/lib/range';
import { useConsoleZone } from '@/lib/time-zone';
import { useRange } from '@/lib/use-range';

export const Route = createFileRoute('/_authed/_workspace/p/$projectId/')({
  staticData: { crumb: 'Overview', range: true },
  loaderDeps: ({ search }) => ({ range: search.range }),
  loader: ({ context, params, deps }) => {
    const range = deps.range && isValidRange(deps.range) ? deps.range : DEFAULT_RANGE;
    context.queryClient.prefetchQuery(overviewQuery(params.projectId, range));
    context.queryClient.prefetchQuery(alertOverviewQuery(params.projectId));
    context.queryClient.prefetchQuery(alertRulesQuery(params.projectId));
  },
  head: () => ({ meta: [{ title: 'Overview · Logbird' }] }),
  component: OverviewPage,
});

function OverviewPage() {
  useConsoleZone(); // Times read the console zone: re-render when the reader switches it.
  const { projectId } = Route.useParams();
  const { range } = useRange();
  // "All time" has no earlier window of the same length to compare against: no trend badges.
  const compare = range !== ALL_RANGE;
  const navigate = useNavigate();
  const project = useQuery(projectQuery(projectId));
  const overview = useQuery(overviewQuery(projectId, range));
  const setup = useQuery(projectSetupQuery(projectId));
  // Another range's KPIs, chart and lists never show under this range's label.
  const data = current(overview);
  // No event stored at all (any range, sample data and console tests included), from this same overview response, so
  // the page never mixes two answers: zeros here would read as facts (#5). A project whose setup was once complete has
  // had events that retention has since removed: it is not told to send its first one.
  const noEvents = Boolean(data && !data.ingest.lastEventAt);
  // First-event wording only once Setup has said this project never completed it; while that is unknown (loading or
  // failed), the neutral wording, which is true either way.
  const neverSetUp = setup.data?.completedAt === null;
  const can = useCan();
  // Alerts sit above the figures: the page fills in once it is known whether there are any, so nothing moves down. A
  // failing request is not waited for.
  const alerts = [useQuery(alertOverviewQuery(projectId)), useQuery(alertRulesQuery(projectId))];
  const loading = awaiting(overview) || alerts.some((query) => query.isPending && !query.failureCount);
  const k = data?.kpis;
  const explore = (q: string) => navigate({ to: '/p/$projectId/events', params: { projectId }, search: (prev) => ({ range: prev.range, q }) });

  const profiles = (kind: 'actor' | 'tenant' | 'executor', rows: { id: string; label: string; count: number; type?: string }[] = []): RankItem[] =>
    rows.map(({ id, label, count, type }) => ({
      key: id,
      label: (
        <>
          {label}
          {type ? <span className="ms-1.5 text-muted-foreground text-xs">{type}</span> : null}
        </>
      ),
      count,
      render: (children, className) => (
        <EntityProfileLink className={className} id={id} kind={kind} projectId={projectId}>
          {children}
        </EntityProfileLink>
      ),
    }));
  const ranks: { title: string; items: RankItem[] }[] = [
    {
      title: 'Top actions',
      items: (data?.topActions ?? []).map((a) => ({
        key: a.id,
        label: <ActionName action={a.id} />,
        count: a.count,
        render: (children, className) => (
          <button className={className} onClick={() => explore(formatTerm('action', a.id))} type="button">
            {children}
          </button>
        ),
      })),
    },
    { title: 'Top actors', items: profiles('actor', data?.topActors) },
    { title: 'Top tenants', items: profiles('tenant', data?.topTenants) },
    { title: 'Top executors', items: profiles('executor', data?.topExecutors) },
  ];

  if (overview.isError && !data) {
    return (
      <div className="p-6">
        <ErrorState error={overview.error} onRetry={() => overview.refetch()} title="Could not load the overview" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5 p-4 sm:p-6">
      <PageHeader
        actions={
          <Button
            render={<Link params={{ projectId }} search={(prev) => ({ range: prev.range })} to="/p/$projectId/events" />}
            size="sm"
            variant="outline"
          >
            Open explorer
          </Button>
        }
        title="Overview"
      />
      <AttentionPanel projectId={projectId} />

      {noEvents ? (
        <EmptyState
          description={
            neverSetUp
              ? 'Send an event to see who did what and how it went.'
              : setup.data?.completedAt
                ? 'Older events passed their retention period and were deleted. No new events have arrived.'
                : undefined
          }
          icon={RadioIcon}
          title={neverSetUp ? 'No events yet' : 'No events stored'}
        >
          <Button render={<Link hash="first-event" params={{ projectId }} to="/p/$projectId/setup" />} size="sm">
            {can('testEvent.send') && neverSetUp ? 'Send your first event' : 'View setup instructions'}
          </Button>
        </EmptyState>
      ) : (
        <>
          <SampleDataBanner className="rounded-lg border" projectId={projectId} />
          <SetupChecklistCard projectId={projectId} projectName={project.data?.name} />

          <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
            <StatCard
              delta={k && compare ? delta(k.events, k.eventsPrev) : undefined}
              label="Events"
              loading={loading}
              onClick={() => explore('')}
              value={k ? formatNumber(k.events) : '—'}
            />
            <StatCard
              delta={k && compare ? delta(k.actors, k.actorsPrev) : undefined}
              // A count of distinct actor ids: an actor recorded by a name or email alone is in the events, not here (#333).
              label="Active actor IDs"
              loading={loading}
              onClick={() => navigate({ to: '/p/$projectId/actors', params: { projectId } })}
              value={k ? formatNumber(k.actors) : '—'}
            />
            <StatCard
              className="col-span-2 md:col-span-1"
              delta={k && compare ? rateChange(k.failureRate, k.events, k.failureRatePrev, k.eventsPrev) : undefined}
              deltaKind="points"
              goodWhen="down"
              label="Failed or denied"
              loading={loading}
              onClick={() => explore('(outcome:failure OR outcome:denied)')}
              value={k && k.events > 0 ? formatPercent(k.failureRate) : '—'}
            />
          </div>

          <Panel
            actions={
              <>
                {loading ? null : (
                  <span className="text-muted-foreground text-xs max-sm:hidden">
                    Last event <Timestamp format="relative" iso={data?.ingest.lastEventAt} />
                  </span>
                )}
                <Button render={<Link params={{ projectId }} search={{ live: true }} to="/p/$projectId/events" />} size="xs" variant="ghost">
                  Open live tail
                </Button>
              </>
            }
            title="Events by outcome"
          >
            <div className="p-3 pb-2">
              {loading ? (
                // The chart (240 px), the gap and the one-row legend below it.
                <Skeleton className="h-[276px] w-full" />
              ) : (
                <OutcomeAreaChart data={data?.series} height={240} onSelectOutcome={(o) => explore(outcomeBandQuery(o))} />
              )}
            </div>
          </Panel>

          {/* The lists that have rows share the width. */}
          <div className="grid gap-3 md:grid-cols-2 xl:auto-cols-fr xl:grid-flow-col xl:grid-cols-none">
            {ranks
              .filter(({ items }) => loading || items.length)
              .map(({ title, items }) => (
                <Panel key={title} title={title}>
                  <RankList items={items} loading={loading} />
                </Panel>
              ))}
          </div>

          {loading || data?.recentProblems.length ? (
            <Panel
              actions={
                <Button
                  render={
                    <Link params={{ projectId }} search={(prev) => ({ range: prev.range, q: RECENT_PROBLEMS_QUERY })} to="/p/$projectId/events" />
                  }
                  size="xs"
                  variant="ghost"
                >
                  View all
                </Button>
              }
              title="Recent problems"
            >
              {loading ? (
                <div className="flex flex-col gap-2 p-3">
                  {placeholderKeys(4).map((key) => (
                    <Skeleton className="h-10 w-full" key={key} />
                  ))}
                </div>
              ) : (
                <ul className="divide-y">
                  {data?.recentProblems.map((e) => (
                    <ProblemRow event={e} key={e.id} projectId={projectId} />
                  ))}
                </ul>
              )}
            </Panel>
          ) : null}
        </>
      )}
    </div>
  );
}

function ProblemRow({ event, projectId }: { event: AuditEvent; projectId: string }) {
  return (
    <li>
      <Link
        className="flex flex-col gap-1 px-4 py-2.5 outline-none transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 sm:flex-row sm:items-center sm:gap-3"
        params={{ projectId }}
        search={(prev) => ({ range: prev.range, ev: event.id, q: formatTerm('id', event.id) })}
        to="/p/$projectId/events"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          <OutcomeDot outcome={event.outcome} />
          <span className="truncate text-sm" dir="auto">
            {eventSentence(event)}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-3 ps-4.5 sm:ps-0">
          <SeverityBadge hideInfo severity={event.severity} />
          <Timestamp className="w-24 shrink-0 text-end text-muted-foreground text-xs" iso={event.timestamp} />
          <ChevronRightIcon aria-hidden className="size-4 text-muted-foreground rtl:rotate-180" />
        </span>
      </Link>
    </li>
  );
}
