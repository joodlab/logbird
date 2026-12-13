import { Button } from '@logbird/ui/components/ui/button';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { LogOutIcon } from 'lucide-react';
import { useEffect } from 'react';
import { BrandLockup } from '@/components/brand';
import { LostWorkspacesAlert } from '@/components/lost-workspaces';
import { SetupSteps } from '@/components/onboarding/setup-steps';
import { workspaceSetupQuery } from '@/lib/api/queries';
import { signOutFromConsole } from '@/lib/sign-out';
import { hasName } from '@/lib/user';

export const Route = createFileRoute('/_authed/onboarding')({
  head: () => ({ meta: [{ title: 'Get started · Logbird' }] }),
  component: OnboardingLayout,
});

const STEPS = [
  { id: 'profile', label: 'You', match: (p: string) => p.startsWith('/onboarding/profile') },
  { id: 'workspace', label: 'Workspace', match: (p: string) => p === '/onboarding' || p === '/onboarding/' },
  { id: 'project', label: 'Project', match: (p: string) => p.startsWith('/onboarding/project') },
  { id: 'first_event', label: 'First event', match: (p: string) => p.startsWith('/onboarding/first-event') },
] as const;

function OnboardingLayout() {
  const { me } = Route.useRouteContext();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const current = Math.max(
    0,
    STEPS.findIndex((s) => s.match(pathname)),
  );
  // Real state, not the URL: a step is done when the server says so, so coming back later shows true progress.
  const setup = useQuery({ ...workspaceSetupQuery(), enabled: me.organizations.length > 0 });
  const { refetch } = setup;
  // Each step changes what is done; re-read the summary whenever the step changes.
  useEffect(() => {
    if (pathname && me.organizations.length > 0) refetch();
  }, [pathname, me.organizations.length, refetch]);
  const server: Record<(typeof STEPS)[number]['id'], boolean> = {
    profile: hasName(me.user),
    workspace: me.organizations.length > 0,
    project: (setup.data?.projects.length ?? 0) > 0,
    first_event: setup.data?.projects.some((p) => p.firstEventAt) ?? false,
  };
  const done = onboardingStepsDone(
    STEPS.map((step) => step.id),
    current,
    server,
  );
  // Someone who joined an existing workspace and is only asked their name has no setup of their own to walk: a stepper
  // would show its workspace, project and first event as theirs (#7).
  const joining = STEPS[current]?.id === 'profile' && me.organizations.length > 0;
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  return (
    <div className="relative flex min-h-svh flex-col">
      <div
        aria-hidden
        className="tm-grid-bg pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_at_top,black_10%,transparent_60%)]"
      />
      <header className="relative flex h-16 items-center justify-between gap-4 px-4 sm:px-6">
        <BrandLockup />
        <div className="flex min-w-0 items-center gap-3 text-muted-foreground text-sm">
          <span className="hidden truncate sm:inline">{me.user.email}</span>
          <Button onClick={() => signOutFromConsole(queryClient, () => navigate({ to: '/login' }))} size="sm" variant="ghost">
            <LogOutIcon />
            Sign out
          </Button>
        </div>
      </header>
      <main className="relative mx-auto flex w-full max-w-3xl flex-1 flex-col gap-8 px-4 pt-6 pb-16 sm:pt-10">
        {/* Every step, not only the workspace one: someone removed from a workspace can land on any of them (#4). */}
        <LostWorkspacesAlert me={me} />
        {joining ? null : <SetupSteps current={current} steps={STEPS.map((step) => ({ id: step.id, label: step.label, done: done[step.id] }))} />}
        <div className="tm-fade-in">
          <Outlet />
        </div>
      </main>
    </div>
  );
}

/**
 * Which onboarding steps read as done. A step after the one being shown is never done: in a second workspace's setup
 * the project and first event belong to the workspace not yet created, not to the active one the server reports (#7).
 */
function onboardingStepsDone<K extends string>(order: readonly K[], current: number, server: Record<K, boolean>): Record<K, boolean> {
  return Object.fromEntries(order.map((id, index) => [id, index <= current && server[id]])) as Record<K, boolean>;
}
