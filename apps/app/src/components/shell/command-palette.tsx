import { EntityAvatar } from '@logbird/ui/components/entity-chip';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@logbird/ui/components/ui/command';
import { useTheme } from '@logbird/ui/theme';
import { useDebouncedValue } from '@tanstack/react-pacer';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  ActivityIcon,
  BookmarkIcon,
  Building2Icon,
  FileSearchIcon,
  GitBranchIcon,
  KeyRoundIcon,
  MonitorIcon,
  MoonIcon,
  RocketIcon,
  SearchIcon,
  SunIcon,
  TimerResetIcon,
  UsersIcon,
  VenetianMaskIcon,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api } from '@/lib/api/client';
import { entitySearchQuery, projectsQuery, viewsQuery } from '@/lib/api/queries';
import { ENTITY_SECTIONS, entityMatchRank, entityQuery, exactPerKind, isExactId, resolveJump, sectionForKind } from '@/lib/entities';
import { formatTerm } from '@/lib/query-language';
import { PROJECT_NAV } from './nav';
import { paletteEntityValue, paletteFilter, paletteKeyedValue, paletteValue } from './palette-filter';

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

export function CommandPalette({ open, onOpenChange, projectId }: { open: boolean; onOpenChange: (open: boolean) => void; projectId?: string }) {
  const navigate = useNavigate();
  const { setTheme, resolvedTheme } = useTheme();
  const [search, setSearch] = useState('');
  const [debounced] = useDebouncedValue(search.trim(), { wait: 180 });
  const projects = useQuery({ ...projectsQuery(), enabled: open });
  const views = useQuery({ ...viewsQuery(projectId ?? ''), enabled: open && Boolean(projectId) });

  const queryClient = useQueryClient();
  // Best match first across kinds; an exact id always leads (the server ranks it first whatever the per-kind cap).
  // One character is enough: ingest accepts an id like `7`.
  const lookup = useQuery({ ...entitySearchQuery(projectId ?? '', debounced), enabled: open && Boolean(projectId) && debounced.length >= 1 });
  // Only an answer for exactly the current text counts: during the debounce the last answer is for older text (its
  // `BIZ_27` must not stand in for a newly typed `biz_27`).
  const found = debounced === search.trim() ? lookup.data?.entities : undefined;
  // Support agents only appear as `impersonator`, never in the actor directory: look them up by name or id.
  const agents = useQuery({
    queryKey: ['palette-support-agents', projectId, debounced],
    enabled: open && Boolean(projectId) && debounced.length >= 2,
    // A failure (e.g. the lookup's time budget on a very busy project) shows a row saying so, never "no agents".
    queryFn: ({ signal }) => api.suggest(projectId ?? '', { field: 'impersonator', prefix: debounced, limit: 4 }, signal).then((r) => r.values),
    retry: false,
    staleTime: 30_000,
  });

  // The highlighted item. When a support agent matches what was typed, highlight them once their lookup lands, so
  // Enter opens the agent's page rather than a free-text search that cannot find what they did as a customer.
  const [highlighted, setHighlighted] = useState('');
  const firstAgent = agents.data?.[0];
  const firstAgentValue = firstAgent ? paletteValue('support', firstAgent.value, firstAgent.label) : '';
  const trimmed = search.trim();
  // Entities whose id is exactly what was typed (`biz_27`, or a record's bare id): opened directly from Jump to.
  const exact = exactPerKind(found, trimmed);
  const openValue = (e: { kind: string; id: string }) => paletteValue('jump', 'open', e.kind, e.id);
  const firstExact = exact[0];
  const firstExactValue = firstExact ? openValue(firstExact) : '';
  // Highlight an exact id once its lookup lands, else a matching support agent, so Enter opens what was meant rather
  // than a free-text search that cannot find an id.
  useEffect(() => {
    if (firstExactValue || firstAgentValue) setHighlighted(firstExactValue || firstAgentValue);
  }, [firstExactValue, firstAgentValue]);
  const others = (found ?? []).filter((e) => !exact.includes(e));
  // "Search events for": an id searches its own events, never free text (which matches names, not ids). Enter can land
  // before the lookup for this exact text (debounce, a slow kind): then finish the lookup first and decide.
  // Each selection, keystroke, close or project change bumps the token: a lookup that lands after the palette closed or
  // moved on does nothing.
  const selection = useRef(0);
  // bump on every change of either, whatever the value
  useEffect(() => {
    selection.current += 1;
  }, [open, projectId]);
  const searchEvents = async () => {
    if (!projectId || !trimmed) return;
    const pid = projectId;
    const text = trimmed;
    const token = ++selection.current;
    // The row shows the id query once the exact id is known: submit exactly that. Otherwise finish the lookup first.
    const run = (q: string) => go(() => navigate({ to: '/p/$projectId/events', params: { projectId: pid }, search: { q } }));
    let id = firstExact;
    if (!id) {
      // Free text is the fallback only when a complete lookup found no exact id. A failed or partial lookup cannot
      // tell, so say so and let the reader choose.
      const answer = await queryClient.fetchQuery(entitySearchQuery(pid, text)).catch(() => null);
      if (token !== selection.current) return;
      id = answer?.entities.find((e) => isExactId(entityMatchRank(e, text)));
      if (!id && (!answer || answer.partial)) {
        toast.error('Could not check whether this is an id', {
          description: 'Some entities could not be searched. Try again, or search it as text.',
          action: { label: 'Search as text', onClick: () => token === selection.current && run(text) },
        });
        return;
      }
    }
    run(id ? entityQuery(id.kind, id.id, id.type) : text);
  };

  const go = (fn: () => void) => {
    selection.current += 1;
    onOpenChange(false);
    setSearch('');
    fn();
  };

  const looksLikeEvent = ULID_RE.test(trimmed) || /^evt_/.test(trimmed);
  const looksLikeOperation = /^op_/.test(trimmed);
  const openEntity = (pid: string, e: NonNullable<typeof found>[number]) => {
    const section = sectionForKind(e.kind);
    go(() =>
      navigate({
        to: `/p/$projectId/${section}/$entityId` as '/p/$projectId/records/$entityId',
        params: { projectId: pid, entityId: e.id },
        search: e.kind === 'target' ? { targetType: e.type } : {},
      }),
    );
  };
  // "Open operation / event" for an id shaped like one: an entity with exactly that id still wins (a tenant can be
  // called `op_customer`). Enter can land before the lookup does, so finish it first, then decide.
  const openByShape = async (shape: 'operation' | 'event') => {
    if (!projectId || !trimmed) return;
    const pid = projectId;
    const text = trimmed;
    const token = ++selection.current;
    // fetchQuery answers from the cache only when that answer is fresh and complete (a partial one is never fresh),
    // and otherwise waits for the lookup, including one already in flight.
    const answer = await queryClient.fetchQuery(entitySearchQuery(pid, text)).catch(() => null);
    if (token !== selection.current) return;
    const target = resolveJump(text, shape, answer?.entities);
    const openShape = () =>
      shape === 'operation'
        ? go(() => navigate({ to: '/p/$projectId/operations/$operationId', params: { projectId: pid, operationId: text } }))
        : go(() => navigate({ to: '/p/$projectId/events', params: { projectId: pid }, search: { q: formatTerm('id', text), ev: text } }));
    if (target.kind === 'entity') return openEntity(pid, target.entity);
    // The shape is the fallback only after a complete lookup found no entity with this id: a failed or partial one
    // cannot tell whether a tenant (or actor, or record) is called this, so say so and let the reader choose.
    if (!answer || answer.partial) {
      toast.error('Could not check whether this is an entity id', {
        description: 'Some entities could not be searched. Try again, or open it anyway.',
        action: { label: `Open ${shape} anyway`, onClick: () => token === selection.current && openShape() },
      });
      return;
    }
    openShape();
  };

  return (
    <CommandDialog
      className="sm:max-w-xl"
      commandProps={{ value: highlighted, onValueChange: setHighlighted, filter: paletteFilter(others, search) }}
      description="Navigate, jump to an entity, event or operation, switch project or theme."
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setSearch('');
      }}
      open={open}
      title="Command palette"
    >
      <CommandInput
        onValueChange={(value) => {
          selection.current += 1;
          setSearch(value);
        }}
        placeholder="Search pages, actors, tenants, records, or paste an event id…"
        value={search}
      />
      <CommandList className="max-h-[min(60vh,28rem)]">
        <CommandEmpty>No matches. Try an id like usr_42 or op_…</CommandEmpty>
        {projectId && agents.data && agents.data.length > 0 ? (
          <CommandGroup heading="Support agents">
            {agents.data.map((a) => (
              <CommandItem
                key={a.value}
                onSelect={() => go(() => navigate({ to: '/p/$projectId/support/$agentId', params: { projectId, agentId: a.value } }))}
                value={paletteValue('support', a.value, a.label)}
              >
                <EntityAvatar id={a.value} name={a.label || a.value} size="sm" />
                <span className="truncate">{a.label || a.value}</span>
                <span className="truncate font-mono text-muted-foreground text-xs">{a.value}</span>
                <CommandShortcut className="flex items-center gap-1">
                  <VenetianMaskIcon className="size-3" />
                  Support
                </CommandShortcut>
              </CommandItem>
            ))}
          </CommandGroup>
        ) : null}
        {projectId && trimmed ? (
          <CommandGroup heading="Jump to">
            {exact.map((e) => {
              const section = sectionForKind(e.kind);
              const Icon = ENTITY_SECTIONS[section].icon;
              return (
                <CommandItem key={`open ${e.kind}:${e.id}`} onSelect={() => openEntity(projectId, e)} value={openValue(e)}>
                  <Icon />
                  <span className="shrink-0 whitespace-nowrap">Open {ENTITY_SECTIONS[section].singular.toLowerCase()}</span>
                  <span className="min-w-0 truncate">{e.name || e.id}</span>
                  {e.name ? <span className="min-w-0 shrink-[2] truncate font-mono text-muted-foreground text-xs">{e.id}</span> : null}
                </CommandItem>
              );
            })}
            {looksLikeEvent ? (
              <CommandItem onSelect={() => openByShape('event')} value={paletteValue('jump', 'event', trimmed)}>
                <FileSearchIcon />
                Open event <span className="font-mono text-xs">{trimmed}</span>
              </CommandItem>
            ) : null}
            {looksLikeOperation ? (
              <CommandItem onSelect={() => openByShape('operation')} value={paletteValue('jump', 'operation', trimmed)}>
                <GitBranchIcon />
                Open operation <span className="font-mono text-xs">{trimmed}</span>
              </CommandItem>
            ) : null}
            {/* Free text searches names and descriptions, never ids: an exact id searches its own events instead. */}
            {firstExact ? (
              <CommandItem onSelect={searchEvents} value={paletteValue('jump', 'search', trimmed)}>
                <SearchIcon />
                <span className="shrink-0 whitespace-nowrap">Search events for</span>
                <span className="min-w-0 truncate font-mono text-xs">{entityQuery(firstExact.kind, firstExact.id, firstExact.type)}</span>
              </CommandItem>
            ) : (
              <CommandItem onSelect={searchEvents} value={paletteValue('jump', 'search', trimmed)}>
                <SearchIcon />
                <span className="shrink-0 whitespace-nowrap">Search events for</span>
                <span className="min-w-0 truncate font-mono text-xs">{trimmed}</span>
              </CommandItem>
            )}
          </CommandGroup>
        ) : null}
        {others.length > 0 ? (
          <CommandGroup heading="Entities">
            {others.map((e) => {
              const section = sectionForKind(e.kind);
              const Icon = ENTITY_SECTIONS[section].icon;
              return (
                <CommandItem
                  key={`${e.kind}:${e.id}`}
                  onSelect={() =>
                    go(() =>
                      navigate({
                        to: `/p/$projectId/${section}/$entityId` as '/p/$projectId/records/$entityId',
                        params: { projectId: projectId ?? '', entityId: e.id },
                        search: e.kind === 'target' ? { targetType: e.type } : {},
                      }),
                    )
                  }
                  // Scored by paletteFilter: entity rows keep the server's rank order and are never dropped.
                  value={paletteEntityValue(e)}
                >
                  <EntityAvatar icon={e.kind === 'actor' && e.type === 'user' ? undefined : Icon} id={e.id} name={e.name || e.id} size="sm" />
                  <span className="truncate">{e.name || e.id}</span>
                  <span className="truncate font-mono text-muted-foreground text-xs">{e.id}</span>
                  <CommandShortcut>{ENTITY_SECTIONS[section].singular}</CommandShortcut>
                </CommandItem>
              );
            })}
          </CommandGroup>
        ) : null}
        {/* After Jump to and Entities: a failed lookup never takes the highlight from a pasted id. */}
        {projectId && agents.isError && trimmed ? (
          <CommandGroup heading="Support agents">
            <CommandItem
              className="text-muted-foreground"
              onSelect={() => go(() => navigate({ to: '/p/$projectId/events', params: { projectId }, search: { q: 'impersonator:*' } }))}
              value={paletteValue('notice', 'support agents unavailable')}
            >
              <VenetianMaskIcon />
              Couldn't search support agents. Try the explorer filter.
            </CommandItem>
          </CommandGroup>
        ) : null}
        {projectId ? (
          <CommandGroup heading="Go to">
            {PROJECT_NAV.flatMap((s) => s.items).map((item) => (
              <CommandItem
                key={item.to}
                keywords={item.keywords?.split(' ')}
                onSelect={() => go(() => navigate({ to: item.to as '/p/$projectId', params: { projectId } }))}
                value={item.label}
              >
                <item.icon />
                {item.label}
              </CommandItem>
            ))}
            <CommandItem
              keywords={['api', 'token', 'secret']}
              onSelect={() => go(() => navigate({ to: '/p/$projectId/settings/keys', params: { projectId } }))}
              value="API keys"
            >
              <KeyRoundIcon />
              API keys
            </CommandItem>
            <CommandItem
              keywords={['retention', 'delete', 'ttl', 'days', 'policy', 'keep', 'purge']}
              onSelect={() => go(() => navigate({ to: '/p/$projectId/settings/retention', params: { projectId } }))}
              value="Retention settings"
            >
              <TimerResetIcon />
              Retention
            </CommandItem>
            <CommandItem
              keywords={['setup', 'quickstart', 'docs', 'sdk', 'onboarding', 'checklist', 'query', 'language', 'help', 'integration', 'guide']}
              onSelect={() => go(() => navigate({ to: '/p/$projectId/setup', params: { projectId } }))}
              value="Setup integration guide"
            >
              <RocketIcon />
              Setup &amp; integration guide
            </CommandItem>
          </CommandGroup>
        ) : null}
        {/* Workspace settings belong to the workspace: reachable from any page, with or without a project. */}
        <CommandGroup heading="Workspace">
          {/* General for owners; the route sends everyone else on to Members. */}
          <CommandItem keywords={['general']} onSelect={() => go(() => navigate({ to: '/workspace' }))} value="Workspace settings">
            <Building2Icon />
            Workspace settings
          </CommandItem>
          <CommandItem
            keywords={['activity', 'audit', 'management', 'history', 'log', 'who']}
            onSelect={() => go(() => navigate({ to: '/workspace/activity' }))}
            value="Workspace activity"
          >
            <ActivityIcon />
            Workspace activity
          </CommandItem>
          <CommandItem
            keywords={['invite', 'team', 'teammates', 'link', 'join', 'people']}
            onSelect={() => go(() => navigate({ to: '/workspace/members' }))}
            value="Members"
          >
            <UsersIcon />
            Members &amp; invites
          </CommandItem>
        </CommandGroup>
        {views.data && views.data.length > 0 ? (
          <CommandGroup heading="Saved views">
            {views.data.map((view) => (
              <CommandItem
                key={view.id}
                onSelect={() =>
                  go(() =>
                    navigate({
                      to: '/p/$projectId/events',
                      params: { projectId: projectId ?? '' },
                      search: {
                        q: view.state.q || undefined,
                        lang: view.state.lang === 'sql' ? ('sql' as const) : undefined,
                        range: view.state.range,
                        cols: view.state.columns?.join(',') || undefined,
                        view: view.id,
                      },
                    }),
                  )
                }
                value={paletteKeyedValue('view', view.name, view.id)}
              >
                <BookmarkIcon />
                {view.name}
              </CommandItem>
            ))}
          </CommandGroup>
        ) : null}
        {projects.data && projects.data.length > 1 ? (
          <CommandGroup heading="Switch project">
            {projects.data.map((p) => (
              <CommandItem
                key={p.id}
                onSelect={() => go(() => navigate({ to: '/p/$projectId', params: { projectId: p.id } }))}
                value={paletteKeyedValue('project', p.name, p.id)}
              >
                <EntityAvatar id={p.id} name={p.name} size="sm" square />
                {p.name}
                {p.id === projectId ? <CommandShortcut>current</CommandShortcut> : null}
              </CommandItem>
            ))}
          </CommandGroup>
        ) : null}
        <CommandSeparator />
        <CommandGroup heading="Theme">
          <CommandItem onSelect={() => go(() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark'))} value="toggle theme dark light">
            {resolvedTheme === 'dark' ? <SunIcon /> : <MoonIcon />}
            Switch to {resolvedTheme === 'dark' ? 'light' : 'dark'} theme
          </CommandItem>
          <CommandItem onSelect={() => go(() => setTheme('system'))} value="system theme">
            <MonitorIcon />
            Use system theme
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
