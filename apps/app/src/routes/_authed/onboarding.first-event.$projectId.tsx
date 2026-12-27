import { Button } from '@logbird/ui/components/ui/button';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, notFound, redirect, useNavigate } from '@tanstack/react-router';
import { ArrowRightIcon } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { NotFound } from '@/components/not-found';
import { ApiKeyStep } from '@/components/setup/api-key-step';
import { FIRST_EVENT_POLL_MS, FirstEventPanel } from '@/components/setup/first-event-panel';
import { ApiRequestError } from '@/lib/api/errors';
import { projectQuery, projectSetupQuery } from '@/lib/api/queries';
import { skipFirstEvent } from '@/lib/onboarding';
import { ensureActiveWorkspace, redirectIfWorkspaceLost } from '@/lib/session';

export const Route = createFileRoute('/_authed/onboarding/first-event/$projectId')({
  beforeLoad: async ({ context }) => {
    const me = await ensureActiveWorkspace(context.queryClient, context.me);
    // No workspace left (removed since this page was bookmarked): onboarding says which one, instead of Project not found.
    if (me.organizations.length === 0) throw redirect({ to: '/onboarding' });
    return { me };
  },
  loader: async ({ context, params }) => {
    try {
      context.queryClient.prefetchQuery(projectSetupQuery(params.projectId, { pollUntilFirstEvent: FIRST_EVENT_POLL_MS }));
      return await context.queryClient.ensureQueryData(projectQuery(params.projectId));
    } catch (error) {
      if (error instanceof ApiRequestError && (error.status === 404 || error.status === 403)) {
        await redirectIfWorkspaceLost(context.queryClient);
        throw notFound();
      }
      throw error;
    }
  },
  head: () => ({ meta: [{ title: 'Send your first event · Logbird' }] }),
  notFoundComponent: () => <NotFound description="This project does not exist in your workspace, or it was deleted." title="Project not found" />,
  component: FirstEventStep,
});

function FirstEventStep() {
  const { projectId } = Route.useParams();
  const project = Route.useLoaderData();
  const navigate = useNavigate();
  const setup = useQuery(projectSetupQuery(projectId, { pollUntilFirstEvent: FIRST_EVENT_POLL_MS }));
  const received = Boolean(setup.data?.ingest.firstEventAt);
  // The earlier steps focus their input; this one has none, so move focus to the heading (not the body) and screen
  // readers announce where "Create project" landed.
  const heading = useRef<HTMLHeadingElement>(null);
  // focus again when the step is reused for another project
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [projectId]);

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-1.5">
        <h1 className="wrap-anywhere font-semibold text-2xl tracking-tight outline-none" ref={heading} tabIndex={-1}>
          Send your first event to {project.name}
        </h1>
        <p className="text-muted-foreground text-sm">
          Any JSON object with an <span className="font-mono text-foreground">action</span> is a valid event.
        </p>
      </div>

      <Step title="Ingest key">
        <ApiKeyStep kind="ingest" projectId={projectId} />
      </Step>

      <Step title="Send an event">
        <FirstEventPanel projectId={projectId} />
      </Step>

      <div className="flex flex-col-reverse items-start gap-3 border-t pt-6 sm:flex-row sm:items-center sm:justify-end">
        {received ? null : (
          <Button
            className="text-muted-foreground"
            data-testid="skip-first-event"
            onClick={() => {
              skipFirstEvent(projectId);
              navigate({ to: '/p/$projectId', params: { projectId } });
            }}
            variant="ghost"
          >
            Skip for now
          </Button>
        )}
        <Button
          disabled={!received}
          onClick={() => navigate({ to: '/p/$projectId', params: { projectId } })}
          title={received ? undefined : 'Waiting for the first event'}
        >
          Continue to overview
          <ArrowRightIcon />
        </Button>
      </div>
    </div>
  );
}

function Step({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-medium text-sm">{title}</h2>
      {children}
    </section>
  );
}
