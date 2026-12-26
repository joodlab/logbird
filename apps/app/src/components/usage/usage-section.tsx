import type { UsageFigure, WorkspaceUsage } from '@logbird/contracts';
import { ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { NativeSelect, NativeSelectOption } from '@logbird/ui/components/ui/native-select';
import { Progress } from '@logbird/ui/components/ui/progress';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { cn } from '@logbird/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronRightIcon } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { HelpTip, SettingsSection } from '@/components/settings-section';
import { usageQuery } from '@/lib/api/usage';
import { formatNumber, pluralize } from '@/lib/format';
import { DailyEventsChart } from './daily-events-chart';
import { currentMonth, dailyEvents, figureText, formatBytes, monthChoices, utcDay, utcMonth } from './usage-format';

const PROJECTS_SHOWN = 5;

/** A workspace's events, queries and storage for one UTC month, against its limits where the server sets any. Owners only. */
export function UsageSection({
  workspaceId,
  month: requested,
  onMonthChange,
}: {
  workspaceId: string;
  /** Undefined: the current month. */
  month: string | undefined;
  onMonthChange: (month: string | undefined) => void;
}) {
  const current = currentMonth();
  const month = requested && requested < current ? requested : undefined;
  const usage = useQuery({
    ...usageQuery(workspaceId, month),
    // Another month of the same workspace stays on screen while the chosen one loads.
    placeholderData: (previous: WorkspaceUsage | undefined) => (previous?.workspaceId === workspaceId ? previous : undefined),
  });
  return (
    <SettingsSection
      action={
        <NativeSelect
          aria-label="Month"
          onChange={(event) => onMonthChange(event.target.value === current ? undefined : event.target.value)}
          size="sm"
          value={month ?? current}
        >
          {monthChoices(month, usage.data?.meteredSince).map((choice) => (
            <NativeSelectOption key={choice} value={choice}>
              {utcMonth(choice)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      }
      description={usage.data?.plan ? `Plan: ${usage.data.plan.id}` : undefined}
      help="Months and days are in UTC. An event counts once, on the day Logbird received it. Deleting events or projects does not lower the count."
      title="Usage"
    >
      {usage.isPending ? (
        <div className="flex flex-col gap-6">
          <div className="grid gap-5 sm:grid-cols-3">
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
          </div>
          <Skeleton className="h-36 w-full" />
        </div>
      ) : usage.isError ? (
        <ErrorState error={usage.error} onRetry={() => usage.refetch()} size="sm" title="Could not load usage" />
      ) : (
        <div
          aria-busy={usage.isPlaceholderData}
          className={cn('flex flex-col gap-6 transition-opacity', usage.isPlaceholderData && 'opacity-60')}
          data-testid="usage"
        >
          <UsageDetails usage={usage.data} />
        </div>
      )}
    </SettingsSection>
  );
}

function UsageDetails({ usage }: { usage: WorkspaceUsage }) {
  const { limits, refused, meteredSince, period } = usage;
  const days = dailyEvents(usage);
  // `limits` is null for a past month, and storage is what is stored now.
  const isCurrent = limits !== null;
  const partial = meteredSince !== null && meteredSince > period.from && meteredSince < period.to;
  return (
    <>
      <dl className="grid gap-5 sm:grid-cols-3">
        <Metered
          figure={usage.events}
          label="Events"
          limit={limits?.events.limit ?? null}
          resetsAt={limits?.resetsAt}
          unsettled={usage.unsettledEvents}
        />
        <Metered
          figure={usage.queries}
          help="Requests that read events, from the console, API keys and viewer tokens. Failed ones count too."
          label="Queries"
          limit={limits?.queries.limit ?? null}
          resetsAt={limits?.resetsAt}
        />
        {isCurrent ? (
          <Figure
            help="Compressed event data stored now, in every project. Indexes and backups are not included."
            label="Storage"
            value={figureText(usage.storage, formatBytes)}
          />
        ) : null}
      </dl>
      {partial ? <p className="text-muted-foreground text-sm">Counting began on {utcDay(meteredSince)}.</p> : null}
      <Refusals rateLimits={usage.rateLimits} refused={refused} />
      {days.some((day) => day.events) ? <DailyEventsChart month={utcMonth(period.month)} rows={days} /> : null}
      <ProjectUsage projects={usage.projects} showStorage={isCurrent} />
    </>
  );
}

function Figure({ label, help, value, children }: { label: string; help?: string; value: string; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="flex items-center gap-1.5 text-muted-foreground text-sm">
        {label}
        {help ? <HelpTip label={label.toLowerCase()}>{help}</HelpTip> : null}
      </dt>
      <dd className="flex flex-col gap-2">
        <span className="font-semibold text-xl tabular-nums">{value}</span>
        {children}
      </dd>
    </div>
  );
}

function Metered({
  label,
  help,
  figure,
  limit,
  resetsAt,
  unsettled = 0,
}: {
  label: string;
  help?: string;
  figure: UsageFigure;
  /** Null: unlimited, or a past month. */
  limit: number | null;
  resetsAt?: string;
  /** Events not confirmed yet. The server counts them toward the limit. */
  unsettled?: number;
}) {
  const used = (figure.value ?? 0) + unsettled;
  const reached = limit !== null && used >= limit;
  return (
    <Figure help={help} label={label} value={figureText(figure)}>
      {limit === null ? null : (
        <>
          <Progress aria-label={`${label} used of the monthly limit`} max={Math.max(limit, 1)} value={limit === 0 ? 1 : Math.min(used, limit)} />
          <span className="text-muted-foreground text-sm">
            of {formatNumber(limit)} a month{resetsAt ? `, resets ${utcDay(resetsAt)} UTC` : ''}
          </span>
          {unsettled > 0 ? <span className="text-muted-foreground text-sm">Plus {formatNumber(unsettled)} being saved</span> : null}
          {reached ? <span className="text-destructive text-sm">Limit reached. New {label.toLowerCase()} are refused until it resets.</span> : null}
        </>
      )}
    </Figure>
  );
}

/** Only what was refused: a month without refusals says nothing. */
function Refusals({ refused, rateLimits }: Pick<WorkspaceUsage, 'refused' | 'rateLimits'>) {
  const byLimit = [
    refused.events.value ? pluralize(refused.events.value, 'event') : null,
    refused.queries.value ? pluralize(refused.queries.value, 'query', 'queries') : null,
  ].filter((part) => part !== null);
  const byRate = refused.rateLimitedRequests.value ?? 0;
  if (!byLimit.length && !byRate) return null;
  return (
    <div className="flex flex-col gap-1 text-sm" data-testid="usage-refused">
      {byLimit.length ? <p>Refused over the monthly limit: {byLimit.join(' and ')}</p> : null}
      {byRate ? (
        <p className="flex items-center gap-1.5">
          Refused for sending too fast: {pluralize(byRate, 'request')}
          <HelpTip label="rate limits">
            Each project can send {formatNumber(rateLimits.ingest)} requests with events and {formatNumber(rateLimits.read)} queries a minute.
          </HelpTip>
        </p>
      ) : null}
    </div>
  );
}

/** Which projects the events came from. With one project it would repeat the totals. */
function ProjectUsage({ projects, showStorage }: { projects: WorkspaceUsage['projects']; showStorage: boolean }) {
  const [all, setAll] = useState(false);
  if (projects.length < 2) return null;
  const sorted = [...projects].sort((a, b) => (b.events.value ?? -1) - (a.events.value ?? -1));
  const shown = all ? sorted : sorted.slice(0, PROJECTS_SHOWN);
  return (
    <div className="flex flex-col gap-1">
      <h3 className="font-medium text-sm">Projects</h3>
      <ul className="-mx-2 flex flex-col">
        {shown.map((project) => {
          const figures = (
            <>
              <span className="tabular-nums sm:w-40 sm:text-end">{figureText(project.events)} events</span>
              {showStorage ? (
                <span className="text-muted-foreground tabular-nums sm:w-32 sm:text-end">{figureText(project.storage, formatBytes)}</span>
              ) : null}
            </>
          );
          const row = 'flex flex-wrap items-center gap-x-4 gap-y-0.5 rounded-md px-2 py-2 text-sm';
          return (
            <li key={project.id}>
              {project.name === null ? (
                <div className={row}>
                  <span className="min-w-0 basis-full text-muted-foreground sm:flex-1 sm:basis-0">Deleted project</span>
                  {figures}
                  <span aria-hidden className="size-4 max-sm:hidden" />
                </div>
              ) : (
                <Link
                  className={cn(row, 'outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring')}
                  params={{ projectId: project.id }}
                  to="/p/$projectId"
                >
                  <span className="min-w-0 basis-full truncate font-medium sm:flex-1 sm:basis-0" dir="auto">
                    {project.name}
                  </span>
                  {figures}
                  <ChevronRightIcon aria-hidden className="ms-auto size-4 text-muted-foreground sm:ms-0" />
                </Link>
              )}
            </li>
          );
        })}
      </ul>
      {sorted.length > shown.length ? (
        <Button className="self-start" onClick={() => setAll(true)} size="sm" variant="ghost">
          Show {sorted.length - shown.length} more
        </Button>
      ) : null}
    </div>
  );
}
