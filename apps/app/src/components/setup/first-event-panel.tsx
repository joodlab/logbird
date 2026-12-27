import { type AuditEvent, type ProjectSetup, SAMPLE_DATA_EVENTS, SAMPLE_DATA_SOURCE } from '@logbird/contracts';
import { OutcomeDot, SeverityBadge } from '@logbird/ui/components/badges';
import { CodeTabs } from '@logbird/ui/components/code-block';
import { EntityChip } from '@logbird/ui/components/entity-chip';
import { StableText } from '@logbird/ui/components/stable-text';
import { ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { useConfirm } from '@logbird/ui/components/ui/confirm';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@logbird/ui/components/ui/tooltip';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CheckIcon, ChevronRightIcon, DatabaseIcon, Loader2Icon, Rows3Icon, SendIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { ActionName } from '@/components/action-name';
import { AdminOnly } from '@/components/admin-gate';
import { EventSheet } from '@/components/explorer/event-sheet';
import { PendingHint } from '@/components/pending-hint';
import { Timestamp } from '@/components/timestamp';
import { projectSetupQuery } from '@/lib/api/queries';
import { eventSentence, personLabel } from '@/lib/events';
import { formatNumber } from '@/lib/format';
import { firstEventCopy } from '@/lib/onboarding';
import { useCan } from '@/lib/permissions';
import { formatTerm } from '@/lib/query-language';
import { curlSnippet, dotnetSnippet, fetchSnippet, sdkInstallComment, sdkSnippet } from '@/lib/snippets';
import { useSessionKey } from './api-key-step';
import { useFirstArrival } from './use-first-arrival';
import { useInvalidateSetup, useSampleData, useTestEvent } from './use-setup';

/** How often the first-event step polls setup while nothing has arrived. */
export const FIRST_EVENT_POLL_MS = 2500;

/** curl / TypeScript SDK / C# (.NET) / fetch, pre-filled with this origin and the session's ingest key. */
function SendEventSnippets({ projectId }: { projectId: string }) {
  const key = useSessionKey(projectId, 'ingest');
  return (
    <div className="flex flex-col gap-2">
      <CodeTabs
        tabs={[
          { id: 'curl', label: 'curl', code: curlSnippet(key), language: 'bash' },
          { id: 'sdk', label: 'TypeScript SDK', code: `${sdkInstallComment()}\n\n${sdkSnippet(key)}`, language: 'ts' },
          { id: 'dotnet', label: 'C# (.NET)', code: dotnetSnippet(key), language: 'csharp' },
          { id: 'fetch', label: 'fetch', code: fetchSnippet(key), language: 'ts' },
        ]}
      />
      {key ? null : (
        <p className="text-muted-foreground text-xs">
          The snippets read <span className="font-mono text-foreground">LOGBIRD_INGEST_KEY</span> from the environment. Create or paste a key above to
          fill it in.
        </p>
      )}
    </div>
  );
}

/**
 * The first-event moment, shared by onboarding and the Setup page: snippets, a live listener that polls setup every
 * few seconds while `firstEventAt` is null, the received event when it lands, plus the test event and sample data
 * shortcuts.
 */
export function FirstEventPanel({ projectId, showSnippets = true }: { projectId: string; showSnippets?: boolean }) {
  const setup = useQuery(projectSetupQuery(projectId, { pollUntilFirstEvent: FIRST_EVENT_POLL_MS }));
  const data = setup.data;
  const first = data?.ingest.firstEvent ?? null;
  const invalidate = useInvalidateSetup(projectId);
  useFirstArrival(data, invalidate);

  if (setup.isPending) return <Skeleton className="h-40 w-full" />;
  if (setup.isError && !data) return <ErrorState error={setup.error} onRetry={() => setup.refetch()} size="sm" />;
  if (!data) return null;

  return (
    <div className="flex flex-col gap-4">
      {showSnippets ? <SendEventSnippets projectId={projectId} /> : null}
      {first ? (
        <ReceivedEvent backendSeen={Boolean(data.ingest.lastEventAt)} event={first} projectId={projectId} />
      ) : (
        <Listening projectId={projectId} sampleLoaded={data.ingest.sampleEvents > 0} />
      )}
      {/* Sample data is for looking around before real events: once the backend has sent one (a console test event
          does not count) it is not promoted here, though sample data already loaded can still be removed (#16). */}
      {!data.ingest.lastEventAt || data.ingest.sampleEvents > 0 ? <SampleDataControl projectId={projectId} setup={data} /> : null}
    </div>
  );
}

function Listening({ projectId, sampleLoaded }: { projectId: string; sampleLoaded: boolean }) {
  const test = useTestEvent(projectId);
  const canSend = useCan()('testEvent.send');
  return (
    <div
      aria-live="polite"
      className="flex flex-col gap-3 rounded-xl border border-dashed bg-card p-4 sm:flex-row sm:items-center sm:justify-between"
      data-testid="first-event-listening"
    >
      <div className="flex items-start gap-3">
        <Loader2Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:animate-spin" />
        <div className="flex flex-col gap-0.5">
          <p className="font-medium text-sm">Waiting for your first event</p>
          {sampleLoaded ? <p className="text-muted-foreground text-xs">Sample events do not count.</p> : null}
        </div>
      </div>
      {canSend ? (
        <Tooltip>
          <TooltipTrigger render={<Button disabled={test.isPending} onClick={() => test.mutate()} size="sm" variant="outline" />}>
            {test.isPending ? <Loader2Icon className="animate-spin" /> : <SendIcon />}
            Send a test event
          </TooltipTrigger>
          <TooltipContent>Sent from the console in your name. It completes this step only.</TooltipContent>
        </Tooltip>
      ) : (
        <AdminOnly allowed={false}>
          <Button disabled size="sm" variant="outline">
            <SendIcon />
            Send a test event
          </Button>
        </AdminOnly>
      )}
    </div>
  );
}

function ReceivedEvent({
  projectId,
  event,
  backendSeen,
}: {
  projectId: string;
  event: AuditEvent;
  /** The backend has sent an event since: stop asking for one. */
  backendSeen: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div aria-live="polite" className="flex flex-col gap-3" data-testid="first-event-received">
      <p className="flex items-center gap-2 font-medium text-sm">
        <span aria-hidden className="flex size-5 shrink-0 items-center justify-center rounded-full bg-outcome-success text-white">
          <CheckIcon className="size-3" strokeWidth={3} />
        </span>
        {firstEventCopy(event.source, backendSeen).cardTitle}
      </p>
      {/* The whole row opens the event; the chevron says so before hover. */}
      <button
        aria-label={`Open event ${event.action}`}
        className="flex min-w-0 items-center gap-3 rounded-lg border bg-background p-3 text-start outline-none transition-colors hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/40"
        onClick={() => setOpen(true)}
        type="button"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-2">
          <span className="flex min-w-0 items-center gap-2">
            <OutcomeDot outcome={event.outcome} />
            <ActionName action={event.action} className="text-[12.5px]" />
            <SeverityBadge hideInfo severity={event.severity} />
            <span className="ms-auto shrink-0 text-muted-foreground text-xs">
              <Timestamp iso={event.timestamp} />
            </span>
          </span>
          <span className="truncate text-sm">{eventSentence(event)}</span>
          <span className="flex flex-wrap items-center gap-1.5">
            {event.actor ? <EntityChip id={event.actor.id} meta={event.actor.type} name={personLabel(event.actor)} /> : null}
            {event.tenant ? <EntityChip id={event.tenant.id} meta="tenant" name={event.tenant.name || event.tenant.id} square /> : null}
            {event.targets.slice(0, 2).map((t) => (
              <EntityChip id={t.id} key={`${t.type}:${t.id}`} meta={t.type} name={t.name || t.id} square />
            ))}
          </span>
        </span>
        <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </button>
      <Button
        className="self-start"
        render={<Link params={{ projectId }} search={{ ev: event.id, range: '30d' }} to="/p/$projectId/events" />}
        size="sm"
        variant="outline"
      >
        <Rows3Icon />
        Open in explorer
      </Button>
      <EventSheet event={event} onOpenChange={setOpen} open={open} projectId={projectId} />
    </div>
  );
}

function SampleDataControl({ projectId, setup }: { projectId: string; setup: ProjectSetup }) {
  const { load, remove } = useSampleData(projectId);
  const confirmRemove = useConfirmRemoveSampleData(setup.ingest.sampleEvents);
  const manage = useCan()('sampleData.manage');
  const loaded = setup.ingest.sampleEvents > 0;
  // Nothing to look at and nothing a member can do about it.
  if (!(loaded || manage)) return null;
  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-muted/30 p-4 sm:flex-row sm:items-center sm:justify-between" data-testid="sample-data">
      <div className="flex flex-col gap-0.5">
        <p className="font-medium text-sm">{loaded ? `${formatNumber(setup.ingest.sampleEvents)} sample events loaded` : 'Sample data'}</p>
        {loaded ? null : (
          <p className="text-muted-foreground text-xs">
            {formatNumber(SAMPLE_DATA_EVENTS)} fictional hotel-booking events over 7 days. They never count toward setup.
          </p>
        )}
        <PendingHint
          className="mt-1"
          pending={load.isPending || remove.isPending}
          slow={
            remove.isPending
              ? 'Removing the sample events and rebuilding the dashboards…'
              : `Writing ${formatNumber(SAMPLE_DATA_EVENTS)} sample events and rebuilding the dashboards…`
          }
          slower="This can take longer on a busy project. This panel updates when it is done."
        />
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
        {loaded ? (
          <>
            <Button
              render={<Link params={{ projectId }} search={{ q: formatTerm('source', SAMPLE_DATA_SOURCE), range: '7d' }} to="/p/$projectId/events" />}
              size="sm"
              variant="outline"
            >
              View sample events
            </Button>
            {manage ? (
              <Button
                disabled={remove.isPending}
                onClick={async () => {
                  if (await confirmRemove()) remove.mutate();
                }}
                size="sm"
                variant="ghost"
              >
                {remove.isPending ? <Loader2Icon className="animate-spin" /> : <Trash2Icon />}
                Remove sample data
              </Button>
            ) : null}
          </>
        ) : (
          <Button disabled={load.isPending} onClick={() => load.mutate()} size="sm" variant="outline">
            {load.isPending ? <Loader2Icon className="animate-spin" /> : <DatabaseIcon />}
            <StableText reserve={['Load sample data', 'Loading…']}>{load.isPending ? 'Loading…' : 'Load sample data'}</StableText>
          </Button>
        )}
      </div>
    </div>
  );
}

/** The one confirmation before removing sample data (Setup, the onboarding first-event step and the sample-data banner). */
export function useConfirmRemoveSampleData(count: number) {
  const confirm = useConfirm();
  return () =>
    confirm({
      title: 'Remove sample data?',
      description: `Deletes every event tagged source:${SAMPLE_DATA_SOURCE}, including any your integration sent with that tag (${formatNumber(count)} when this page last checked). Events with any other source are not touched.`,
      confirmLabel: 'Remove sample data',
      destructive: true,
    });
}
