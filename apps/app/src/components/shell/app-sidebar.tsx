import { EntityAvatar } from '@logbird/ui/components/entity-chip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@logbird/ui/components/ui/dropdown-menu';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarRail,
  useSidebar,
} from '@logbird/ui/components/ui/sidebar';
import { useTheme } from '@logbird/ui/theme';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import {
  BookOpenIcon,
  BracesIcon,
  Building2Icon,
  CheckIcon,
  ChevronsUpDownIcon,
  FolderPlusIcon,
  LogOutIcon,
  MonitorIcon,
  MoonIcon,
  PlusIcon,
  SunIcon,
  UserIcon,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { UserAvatar } from '@/components/account/user-avatar';
import { BrandMark } from '@/components/brand';
import { NewProjectDialog } from '@/components/projects/new-project-dialog';
import { SetupProgress } from '@/components/setup/setup-progress';
import { meQuery, projectsQuery, viewsQuery } from '@/lib/api/queries';
import { authCall, authClient } from '@/lib/auth-client';
import { canDo } from '@/lib/permissions';
import { sortProjectsByActivity } from '@/lib/projects';
import { signOutFromConsole } from '@/lib/sign-out';
import { displayName, hasName } from '@/lib/user';
import { PROJECT_NAV } from './nav';

export function AppSidebar({ projectId }: { projectId?: string }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { setOpenMobile, isMobile, openMobile } = useSidebar();
  const closeMobile = () => isMobile && setOpenMobile(false);
  const router = useRouter();
  // The project switcher, account menu and new project dialog can navigate from inside the phone sheet.
  useEffect(() => {
    if (!openMobile) {
      return;
    }
    return router.subscribe('onResolved', ({ hrefChanged }) => {
      if (hrefChanged) {
        setOpenMobile(false);
      }
    });
  }, [openMobile, router, setOpenMobile]);
  const views = useQuery({ ...viewsQuery(projectId ?? ''), enabled: Boolean(projectId) });
  const me = useQuery(meQuery());
  const projects = useQuery(projectsQuery());
  const workspaceName = me.data?.organizations.find((o) => o.id === me.data?.activeOrganizationId)?.name;
  const projectName = projects.data?.find((p) => p.id === projectId)?.name;
  // The phone sheet is announced as "Navigation, <workspace> · <project>".
  const where = [workspaceName, projectName].filter(Boolean).join(' · ') || undefined;

  return (
    <Sidebar collapsible="icon" mobileDescription={where} mobileTitle="Navigation" variant="inset">
      <SidebarHeader className="gap-1">
        <WorkspaceSwitcher projectId={projectId} />
      </SidebarHeader>
      <SidebarContent className="gap-0 py-1">
        <nav aria-label={projectId ? 'Project navigation' : 'Workspace navigation'}>
          {projectId ? (
            PROJECT_NAV.map((section) => (
              <SidebarGroup className="py-1.5" key={section.group ?? 'main'}>
                {section.group ? <SidebarGroupLabel className="h-7 text-[11px] uppercase tracking-wider">{section.group}</SidebarGroupLabel> : null}
                <SidebarMenu className="gap-0.5">
                  {section.items.map((item) => {
                    const href = item.to.replace('$projectId', projectId);
                    const active = item.exact ? pathname === href || pathname === `${href}/` : pathname === href || pathname.startsWith(`${href}/`);
                    return (
                      <SidebarMenuItem key={item.to}>
                        <SidebarMenuButton
                          className="h-8 pointer-coarse:h-11"
                          isActive={active}
                          onClick={closeMobile}
                          render={<Link activeOptions={{ exact: item.exact, includeSearch: false }} params={{ projectId }} to={item.to} />}
                          tooltip={item.label}
                        >
                          <item.icon />
                          <span>{item.label}</span>
                        </SidebarMenuButton>
                        {item.to === '/p/$projectId/views' && (views.data?.length ?? 0) > 0 ? (
                          <SidebarMenuSub>
                            {views.data?.slice(0, 6).map((view) => (
                              <SidebarMenuSubItem key={view.id}>
                                <SidebarMenuSubButton
                                  className="pointer-coarse:h-11"
                                  onClick={closeMobile}
                                  render={
                                    <Link
                                      params={{ projectId }}
                                      search={{
                                        q: view.state.q || undefined,
                                        lang: view.state.lang === 'sql' ? ('sql' as const) : undefined,
                                        range: view.state.range,
                                        cols: view.state.columns?.join(',') || undefined,
                                        view: view.id,
                                      }}
                                      to="/p/$projectId/events"
                                    />
                                  }
                                  size="sm"
                                >
                                  <span>{view.name}</span>
                                </SidebarMenuSubButton>
                              </SidebarMenuSubItem>
                            ))}
                          </SidebarMenuSub>
                        ) : null}
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroup>
            ))
          ) : (
            <SidebarGroup>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    className="pointer-coarse:h-11"
                    isActive={pathname.startsWith('/projects')}
                    onClick={closeMobile}
                    render={<Link to="/projects" />}
                    tooltip="Projects"
                  >
                    <FolderPlusIcon />
                    <span>Projects</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroup>
          )}
        </nav>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          {projectId ? <SetupProgress projectId={projectId} /> : null}
          <SidebarMenuItem>
            <SidebarMenuButton
              className="h-8 pointer-coarse:h-11"
              isActive={pathname.startsWith('/workspace')}
              onClick={closeMobile}
              render={<Link to="/workspace/members" />}
              tooltip="Workspace settings"
            >
              <Building2Icon />
              <span>Workspace settings</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <UserMenu />
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}

function WorkspaceSwitcher({ projectId }: { projectId?: string }) {
  const me = useQuery(meQuery());
  const projects = useQuery(projectsQuery());
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const workspace = me.data?.organizations.find((o) => o.id === me.data?.activeOrganizationId);
  const project = projects.data?.find((p) => p.id === projectId);
  const canCreateProject = canDo(workspace?.role, 'project.create');
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  /** The dialog opens from a menu item that unmounts: return focus to the switcher itself. */
  const switcherButton = useRef<HTMLButtonElement>(null);

  const switchWorkspace = async (organizationId: string) => {
    try {
      await authCall(authClient.organization.setActive({ organizationId }));
      queryClient.clear();
      await navigate({ to: '/' });
    } catch (error) {
      toast.error('Could not switch workspace', { description: error instanceof Error ? error.message : undefined });
    }
  };

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            ref={switcherButton}
            render={
              <SidebarMenuButton className="h-11 data-open:bg-sidebar-accent" size="lg">
                <BrandMark className="size-7 shrink-0" />
                <span className="flex min-w-0 flex-1 flex-col text-start leading-tight">
                  <span className="truncate font-semibold text-[13px] text-sidebar-accent-foreground">{project?.name ?? 'Select a project'}</span>
                  <span className="truncate text-[11px] text-muted-foreground">{workspace?.name ?? 'Workspace'}</span>
                </span>
                <ChevronsUpDownIcon className="ms-auto size-4 text-muted-foreground" />
              </SidebarMenuButton>
            }
          />
          <DropdownMenuContent align="start" className="w-64 max-w-[calc(100vw-2rem)]">
            <DropdownMenuGroup>
              <DropdownMenuLabel className="wrap-anywhere text-[11px] uppercase tracking-wider">Projects in {workspace?.name}</DropdownMenuLabel>
              {sortProjectsByActivity(projects.data ?? []).map((p) => (
                <DropdownMenuItem
                  aria-current={p.id === projectId ? 'true' : undefined}
                  key={p.id}
                  onClick={() => navigate({ to: '/p/$projectId', params: { projectId: p.id } })}
                >
                  <EntityAvatar id={p.id} name={p.name} size="sm" square />
                  <span className="min-w-0 flex-1 wrap-anywhere">{p.name}</span>
                  {p.id === projectId ? <CheckIcon className="size-4 text-brand" /> : null}
                </DropdownMenuItem>
              ))}
              {canCreateProject ? (
                <DropdownMenuItem onClick={() => setNewProjectOpen(true)}>
                  <PlusIcon />
                  New project
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <EntityAvatar id={workspace?.id ?? ''} name={workspace?.name ?? ''} size="sm" square />
                <span className="flex-1 truncate">Switch workspace</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-max min-w-[min(14rem,calc(100vw-2rem))] max-w-[min(24rem,calc(100vw-2rem))]">
                {me.data?.organizations.map((org) => (
                  <DropdownMenuItem
                    aria-current={org.id === workspace?.id ? 'true' : undefined}
                    key={org.id}
                    onClick={() => org.id !== workspace?.id && switchWorkspace(org.id)}
                  >
                    <EntityAvatar id={org.id} name={org.name} size="sm" square />
                    {/* Wraps instead of truncating: two workspaces can share a long prefix (#19). */}
                    <span className="min-w-0 flex-1 break-words">{org.name}</span>
                    {org.id === workspace?.id ? <CheckIcon className="size-4 text-brand" /> : null}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => navigate({ to: '/onboarding', search: { another: true } })}>
                  <PlusIcon />
                  New workspace
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuItem onClick={() => navigate({ to: '/projects' })}>
              <FolderPlusIcon />
              All projects
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {canCreateProject ? (
          <NewProjectDialog finalFocus={switcherButton} onOpenChange={setNewProjectOpen} open={newProjectOpen} workspaceName={workspace?.name} />
        ) : null}
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function UserMenu() {
  const me = useQuery(meQuery());
  const { theme, setTheme } = useTheme();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const user = me.data?.user;
  return (
    <SidebarMenuItem>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <SidebarMenuButton className="h-10 data-open:bg-sidebar-accent" size="lg">
              <UserAvatar size="md" user={user} />
              <span className="flex min-w-0 flex-1 flex-col text-start leading-tight">
                <span className="truncate font-medium text-[13px] text-sidebar-accent-foreground" dir="auto">
                  {displayName(user)}
                </span>
                <span className="truncate text-[11px] text-muted-foreground">{user?.email}</span>
              </span>
              <ChevronsUpDownIcon className="ms-auto size-4 text-muted-foreground" />
            </SidebarMenuButton>
          }
        />
        <DropdownMenuContent align="start" className="w-60" side="top">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="flex items-center gap-2.5 font-normal">
              <UserAvatar size="md" user={user} />
              <span className="flex min-w-0 flex-col">
                <span className="truncate font-medium text-foreground text-sm" dir="auto">
                  {displayName(user)}
                </span>
                <span className="truncate text-muted-foreground text-xs">{user?.email}</span>
              </span>
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem render={<Link to="/account" />}>
              <UserIcon />
              {hasName(user) ? 'Account settings' : 'Add your name'}
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel className="text-[11px] uppercase tracking-wider">Theme</DropdownMenuLabel>
            <DropdownMenuRadioGroup onValueChange={(value) => setTheme(value as 'light' | 'dark' | 'system')} value={theme}>
              <DropdownMenuRadioItem value="light">
                <SunIcon />
                Light
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="dark">
                <MoonIcon />
                Dark
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="system">
                <MonitorIcon />
                System
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            render={
              <a
                aria-label="Product spec (opens in a new tab)"
                href="https://github.com/joodlab/logbird/blob/master/docs/SPEC.md"
                rel="noreferrer"
                target="_blank"
              />
            }
          >
            <BookOpenIcon />
            Product spec
          </DropdownMenuItem>
          <DropdownMenuItem render={<a aria-label="API reference (opens in a new tab)" href="/docs" rel="noreferrer" target="_blank" />}>
            <BracesIcon />
            API reference
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => signOutFromConsole(queryClient, () => navigate({ to: '/login' }))}>
            <LogOutIcon />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  );
}
