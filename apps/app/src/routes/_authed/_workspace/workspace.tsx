import { EmptyState } from '@logbird/ui/components/states';
import { cn } from '@logbird/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Outlet, retainSearchParams, useRouterState } from '@tanstack/react-router';
import { z } from 'zod';
import { WorkspaceDeletionProgress } from '@/components/lifecycle/delete-workspace';
import { SettingsTabs } from '@/components/settings-tabs';
import { AppShell } from '@/components/shell/app-shell';
import { meQuery, projectsQuery } from '@/lib/api/queries';
import { hasRole } from '@/lib/organization';
import { lastProject } from '@/lib/session';

export const Route = createFileRoute('/_authed/_workspace/workspace')({
  // Workspace activity reads the shared `range` param: a malformed one (`range=0`, decoded as a number) falls back to the default.
  validateSearch: z.object({ range: z.string().optional().catch(undefined) }),
  // Moving between Members and Workspace activity keeps a chosen range (as project pages do).
  search: { middlewares: [retainSearchParams(['range'])] },
  staticData: { crumb: 'Workspace settings', crumbTo: '/workspace' },
  head: () => ({ meta: [{ title: 'Workspace settings · Logbird' }] }),
  component: WorkspaceSettingsLayout,
});

/** What belongs to the whole workspace rather than one project. General (usage and deletion) is for owners. */
const TABS = [
  { to: '/workspace/members', label: 'Members' },
  { to: '/workspace/activity', label: 'Workspace activity' },
] as const;
const OWNER_TABS = [{ to: '/workspace', label: 'General' }, ...TABS] as const;

function WorkspaceSettingsLayout() {
  const { workspace: opened, me: initialMe } = Route.useRouteContext();
  const me = useQuery({ ...meQuery(), initialData: initialMe });
  // The current record: a deletion may have been requested since this page opened.
  const workspace = me.data.organizations.find((o) => o.id === opened.id) ?? opened;
  const owner = hasRole(workspace.role, 'owner');
  const deleting = Boolean(workspace.deletionRequestedAt);
  const pathname = useRouterState({ select: (s) => s.location.pathname.replace(/\/$/, '') });
  // Keep the project nav in the sidebar when coming from a project of this workspace (a project remembered from another
  // workspace is not listed here, so the sidebar shows workspace navigation only).
  const projects = useQuery({ ...projectsQuery(), enabled: !deleting });
  const remembered = typeof window === 'undefined' ? null : lastProject();
  const projectId = remembered && projects.data?.some((p) => p.id === remembered && p.organizationId === workspace.id) ? remembered : undefined;
  const fills = pathname === '/workspace/activity' && !deleting;
  return (
    <AppShell projectId={projectId}>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="border-b px-4 pt-5 sm:px-6">
          <h1 className="font-semibold text-xl tracking-tight">Workspace settings</h1>
          <p className="mt-0.5 text-muted-foreground text-sm">{workspace.name}</p>
          {deleting ? (
            <div className="h-4" />
          ) : (
            <SettingsTabs label="Workspace settings sections" pathname={pathname} tabs={owner ? OWNER_TABS : TABS} />
          )}
        </div>
        <div className={cn('w-full', fills ? 'flex min-h-0 flex-1 flex-col' : 'max-w-4xl p-4 sm:p-6')} data-fills-viewport={fills || undefined}>
          {!deleting ? (
            <Outlet />
          ) : owner ? (
            <WorkspaceDeletionProgress userId={me.data.user.id} workspace={workspace} />
          ) : (
            <EmptyState
              description="An owner asked to delete it. Its projects and events are no longer available."
              title={`${workspace.name} is being deleted`}
            />
          )}
        </div>
      </div>
    </AppShell>
  );
}
