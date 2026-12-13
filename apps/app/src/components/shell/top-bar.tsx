import { TimeRangePicker } from '@logbird/ui/components/time-range-picker';
import { Button } from '@logbird/ui/components/ui/button';
import { Kbd } from '@logbird/ui/components/ui/kbd';
import { Separator } from '@logbird/ui/components/ui/separator';
import { SidebarTrigger } from '@logbird/ui/components/ui/sidebar';
import { cn } from '@logbird/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { Link, useMatches, useParams } from '@tanstack/react-router';
import { ChevronRightIcon, SearchIcon } from 'lucide-react';
import { useMemo, useSyncExternalStore } from 'react';
import { projectQuery, projectsQuery } from '@/lib/api/queries';
import { useCrumb } from '@/lib/crumbs';
import { zoneOffsetMs } from '@/lib/format';
import { modKeyLabel, useIsMac } from '@/lib/platform';
import { absoluteRange, RANGE_PRESETS, rangeLabel, rangeShortLabel, resolveRange } from '@/lib/range';
import { useConsoleZone } from '@/lib/time-zone';
import { useRange } from '@/lib/use-range';

/**
 * The project crumb's name, from the project list entry and the cached project detail, each with the time it was last
 * read successfully (`dataUpdatedAt`): the later read wins, so a rename shows and a failed list refresh (which keeps
 * its last successful data and time) never brings back an older name. Without a server-side version on projects this
 * is arrival order, so one narrow race remains: a detail read that started before a rename but answered after the
 * list's newer read (tracked in the follow-up issue).
 */
export function projectCrumbName(
  listed: { name: string; at: number } | undefined,
  detail: { name: string; at: number } | undefined,
): string | undefined {
  if (listed && (!detail || listed.at >= detail.at)) return listed.name;
  return detail?.name ?? listed?.name;
}

const phoneQuery = '(width < 40rem)';
const subscribePhone = (onChange: () => void) => {
  const media = window.matchMedia(phoneQuery);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
};

export function TopBar({ onOpenPalette, projectMissing = false }: { onOpenPalette: () => void; projectMissing?: boolean }) {
  // Range labels and the custom range editor follow the console zone; re-render when the reader switches it.
  const zone = useConsoleZone();
  const pickerZone = useMemo(() => ({ offsetMs: zoneOffsetMs, label: zone }), [zone]);
  const matches = useMatches();
  const params = useParams({ strict: false }) as { projectId?: string };
  // The project's name comes from the workspace's project list (the sidebar reads it too), never a fetch by id, so a
  // stale link sends no request answering 404. A project the route found missing gets no crumb, sections or range.
  const projects = useQuery(projectsQuery());
  const listed = projects.data?.find((p) => p.id === params.projectId);
  // While the list is unreadable, loading or lacks the project, the detail the route loader already read names the crumb
  // (#339). `enabled: false` subscribes to that cached detail (a rename updates it) without ever fetching it, so a stale
  // id still sends nothing. Whichever was read successfully last names the project (see projectCrumbName).
  const detail = useQuery({ ...projectQuery(params.projectId ?? ''), enabled: false });
  const name = projectCrumbName(
    listed ? { name: listed.name, at: projects.dataUpdatedAt } : undefined,
    detail.data ? { name: detail.data.name, at: detail.dataUpdatedAt } : undefined,
  );
  const projectId = projectMissing ? undefined : params.projectId;
  const dynamicCrumb = useCrumb();
  const { range, setRange, wholeHistory } = useRange();
  const resolved = useMemo(() => {
    const r = resolveRange(range);
    return { from: new Date(r.fromMs), to: new Date(r.toMs) };
  }, [range]);

  const sections = (projectMissing ? [] : matches)
    .filter((m) => m.staticData?.crumb)
    .map((m) => ({
      id: m.id,
      label: m.staticData.crumb as string,
      path: m.pathname,
      to: m.staticData.crumbTo && projectId ? m.staticData.crumbTo.replace('$projectId', projectId) : undefined,
      search: m.staticData.crumbSearch,
    }));
  // A project that is not found has no range to pick.
  const showRange = !projectMissing && matches.some((m) => m.staticData?.range);
  const isMac = useIsMac();
  const phone = useSyncExternalStore(
    subscribePhone,
    () => window.matchMedia(phoneQuery).matches,
    () => false,
  );

  return (
    <header className="relative z-20 flex h-12 shrink-0 items-center gap-2 border-b bg-background px-3 sm:px-4">
      <SidebarTrigger className="-ms-1 text-muted-foreground" />
      <Separator className="me-1 h-4 data-[orientation=vertical]:self-center" orientation="vertical" />
      <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-1 text-sm">
        {projectId ? (
          <Link
            activeOptions={{ exact: true, includeSearch: false }}
            className="-my-3 hidden max-w-40 truncate py-3 text-muted-foreground hover:text-foreground sm:block"
            params={{ projectId }}
            to="/p/$projectId"
          >
            {name ?? '…'}
          </Link>
        ) : null}
        {sections.map((s, i) => {
          const last = i === sections.length - 1 && !dynamicCrumb;
          return (
            // Section crumbs ("Actors", "Settings") stay whole; only the page's own name truncates. On a phone only the
            // page's own name shows: a section cut to "R…" helps nobody, and the sidebar is one tap away.
            <span className={cn('flex min-w-0 items-center gap-1', !last && 'shrink-0 max-sm:hidden')} key={s.id}>
              {i === 0 && !projectId ? null : <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/60 max-sm:hidden" />}
              {last ? (
                <span aria-current="page" className="truncate font-medium">
                  {s.label}
                </span>
              ) : (
                <Link
                  className="-my-3 truncate py-3 text-muted-foreground hover:text-foreground"
                  to={s.to ?? (dynamicCrumb && i === sections.length - 1 ? s.path.replace(/\/[^/]+\/?$/, '') : s.path)}
                  search={s.search ? (prev: { range?: string }) => ({ range: prev.range, ...s.search }) : undefined}
                >
                  {s.label}
                </Link>
              )}
            </span>
          );
        })}
        {dynamicCrumb ? (
          <span className="flex min-w-0 items-center gap-1">
            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/60 max-sm:hidden" />
            <span aria-current="page" className="truncate font-medium">
              {dynamicCrumb}
            </span>
          </span>
        ) : null}
      </nav>
      <div className="flex shrink-0 items-center gap-2">
        {showRange ? (
          <TimeRangePicker
            className="w-auto max-w-[min(60vw,15rem)] md:max-w-48 lg:max-w-[min(40vw,28rem)]"
            // An entity page with no range chosen shows its whole History; the range scopes only the summary (stats,
            // support split, activity chart). The picker says so; picking a range narrows the History too.
            label={rangeButtonLabel(range, wholeHistory, phone)}
            onChange={setRange}
            presets={RANGE_PRESETS}
            resolved={resolved}
            toAbsolute={(from, to) => absoluteRange(from.getTime(), to.getTime())}
            value={range}
            zone={pickerZone}
          />
        ) : null}
        <Button
          aria-keyshortcuts={isMac ? 'Meta+k' : 'Control+k'}
          aria-label="Open command palette"
          className="w-(--control-size-compact) justify-start gap-2 px-0 font-normal text-muted-foreground max-sm:justify-center sm:w-40 sm:px-2.5 sm:pe-1.5 lg:w-52"
          onClick={onOpenPalette}
          size="sm"
          variant="outline"
        >
          <SearchIcon />
          <span className="hidden flex-1 text-start sm:inline">Jump to…</span>
          <Kbd className="hidden sm:inline-flex">{modKeyLabel(isMac, 'K')}</Kbd>
        </Button>
      </div>
    </header>
  );
}

/** The picker's label: "Last 24 hours", or "Summary: Last 24 hours" on an entity page whose History shows everything. */
function rangeButtonLabel(range: string, wholeHistory: boolean, phone: boolean): string {
  const label = phone ? rangeShortLabel(range) : rangeLabel(range);
  return wholeHistory ? `Summary: ${label}` : label;
}
