import { SidebarMenuButton, SidebarMenuItem, useSidebar } from '@logbird/ui/components/ui/sidebar';
import { useQuery } from '@tanstack/react-query';
import { Link, useRouterState } from '@tanstack/react-router';
import { projectSetupQuery } from '@/lib/api/queries';
import { useCan } from '@/lib/permissions';
import { ProgressRing, stepCopy } from './steps';

/**
 * Compact "Finish setup 5/8" item for the project sidebar — the way into the Setup page while setup is incomplete.
 * Hidden for good once setup was completed the first time (`completedAt`, persisted by the server), even if a step
 * regresses later, and while the checklist is dismissed; the page stays reachable from Settings and ⌘K. Only owners
 * and admins see it: every remaining step (keys, retention, invitations) is theirs to do, so members would get a
 * permanent nag they cannot act on. In icon mode the ring stays and the tooltip says what is next.
 */
export function SetupProgress({ projectId }: { projectId: string }) {
  const manage = useCan()('setup.manage');
  const setup = useQuery({ ...projectSetupQuery(projectId), enabled: manage });
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { isMobile, setOpenMobile } = useSidebar();
  const data = setup.data;
  if (!manage || !data || data.complete || data.completedAt || data.dismissedAt) return null;
  const { done, total } = data.progress;
  const next = data.nextStep ? stepCopy(data.nextStep, data, 'todo').title : null;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        className="h-9 pointer-coarse:h-11"
        data-testid="sidebar-setup-progress"
        isActive={pathname.endsWith('/setup')}
        onClick={() => isMobile && setOpenMobile(false)}
        render={<Link params={{ projectId }} to="/p/$projectId/setup" />}
        tooltip={next ? `Setup ${done}/${total} · next: ${next}` : `Setup ${done}/${total}`}
      >
        <ProgressRing done={done} size={16} total={total} />
        <span className="flex min-w-0 flex-1 flex-col leading-tight">
          <span className="truncate">Finish setup</span>
          {next ? <span className="truncate text-[11px] text-muted-foreground">Next: {next}</span> : null}
        </span>
        <span className="ms-auto font-medium text-[11px] text-muted-foreground tabular-nums">
          {done}/{total}
        </span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
