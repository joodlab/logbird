import { EVENT_STORAGE_LIMIT_DAYS, type Project, type RetentionStatus } from '@logbird/contracts';
import { StableText } from '@logbird/ui/components/stable-text';
import { ErrorState } from '@logbird/ui/components/states';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@logbird/ui/components/ui/alert-dialog';
import { Button } from '@logbird/ui/components/ui/button';
import { Input } from '@logbird/ui/components/ui/input';
import { Label } from '@logbird/ui/components/ui/label';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { Loader2Icon, TriangleAlertIcon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { ProtectionSection, SAFEGUARD_COPY } from '@/components/lifecycle/protection';
import { PendingHint } from '@/components/pending-hint';
import { RetentionPicker } from '@/components/retention-picker';
import { NextPurge, StatusItem } from '@/components/retention-status';
import { SettingsSection } from '@/components/settings-section';
import { Timestamp } from '@/components/timestamp';
import { api } from '@/lib/api/client';
import { current } from '@/lib/api/current';
import { ApiRequestError, errorMessage } from '@/lib/api/errors';
import { deletionHolds, safeguardsQuery } from '@/lib/api/lifecycle';
import { keys, projectQuery, retentionQuery } from '@/lib/api/queries';
import { formatNumber, formatRetention, pluralize } from '@/lib/format';
import { useCan } from '@/lib/permissions';

export const Route = createFileRoute('/_authed/_workspace/p/$projectId/settings/retention')({
  head: () => ({ meta: [{ title: 'Retention · Project settings · Logbird' }] }),
  staticData: { crumb: 'Retention' },
  component: RetentionSettings,
});

const DAY = 86_400_000;

function RetentionSettings() {
  const { projectId } = Route.useParams();
  const project = useQuery(projectQuery(projectId));
  if (!project.data) return <Skeleton className="h-96 w-full rounded-xl" />;
  return <RetentionForm key={`${project.data.id}-${project.data.retentionDays}`} project={project.data} />;
}

function RetentionForm({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const status = useQuery(retentionQuery(project.id));
  const [picked, setDays] = useState(project.retentionDays);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const manage = useCan()('retention.manage');
  // Unknown while loading or after a failure: the server refuses a lower window under a lock or pause either way.
  const hold = deletionHolds(useQuery(safeguardsQuery(project.id)).data)[0];
  // A shorter window picked before the lock or pause was known falls back to the current one.
  const days = hold ? Math.max(picked, project.retentionDays) : picked;
  const lowering = days < project.retentionDays;
  const changed = days !== project.retentionDays;
  const cutoff = new Date(Date.now() - days * DAY);

  // The server counts exactly what a lower window deletes (`?preview=<days>`).
  const preview = useQuery({ ...retentionQuery(project.id, days), enabled: lowering, placeholderData: keepPreviousData });
  const doomed = lowering ? (current(preview)?.previewDeletedEvents ?? undefined) : undefined;

  const save = useMutation({
    mutationFn: (confirm?: string) => api.projects.update(project.id, { retentionDays: days, confirm }),
    onSuccess: async (updated) => {
      setConfirmOpen(false);
      await queryClient.invalidateQueries({ queryKey: keys.project(project.id) });
      await queryClient.invalidateQueries({ queryKey: keys.projects });
      toast.success(`Retention set to ${formatRetention(updated.retentionDays)}`, {
        description: lowering
          ? `${doomed === undefined ? 'Events' : pluralize(doomed, 'event')} past the new window ${doomed === 1 ? 'was' : 'were'} permanently deleted.`
          : undefined,
      });
    },
    onError: (error) => {
      // A lock or pause placed since this page loaded refuses it: show it.
      queryClient.invalidateQueries({ queryKey: safeguardsQuery(project.id).queryKey });
      if (!(error instanceof ApiRequestError && error.code === 'confirmation_required'))
        toast.error('Could not change retention', { description: errorMessage(error) });
    },
  });

  return (
    <div className="flex flex-col gap-5">
      <SettingsSection
        description={
          manage ? 'Older events are permanently deleted.' : 'Older events are permanently deleted. Only owners and admins can change this.'
        }
        footer={
          manage ? (
            <>
              {changed ? (
                <Button onClick={() => setDays(project.retentionDays)} size="sm" variant="ghost">
                  Cancel
                </Button>
              ) : null}
              <Button
                disabled={!changed || save.isPending}
                loading={save.isPending && !lowering}
                onClick={() => (lowering ? setConfirmOpen(true) : save.mutate(undefined))}
                size="sm"
                variant={lowering ? 'destructive' : 'default'}
              >
                <StableText reserve={['Save retention', 'Lower retention…']}>{lowering ? 'Lower retention…' : 'Save retention'}</StableText>
              </Button>
            </>
          ) : undefined
        }
        title="Retention"
      >
        <RetentionPicker current={project.retentionDays} disabled={!manage} min={hold ? project.retentionDays : 0} onChange={setDays} value={days} />
        {hold && manage ? <p className="text-sm">{SAFEGUARD_COPY[hold.kind].name} is on, so retention can only be raised.</p> : null}
        {lowering ? (
          <div className="tm-fade-in flex items-start gap-2.5 rounded-lg bg-destructive/5 px-3 py-2.5 text-sm" role="status">
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
            <p>
              Lowering to {formatRetention(days)} deletes every event before{' '}
              <Timestamp className="font-medium" format="full" iso={cutoff.toISOString()} />.{' '}
              <DoomedCount count={doomed} error={preview.isError} loading={preview.isFetching} />
            </p>
          </div>
        ) : changed ? (
          <p className="text-muted-foreground text-sm">Events already deleted do not come back.</p>
        ) : null}
      </SettingsSection>

      <SettingsSection help="Logbird deletes expired events every hour, and right after retention is lowered." title="Deletion status">
        {status.isPending ? (
          <div className="grid gap-x-6 gap-y-5 sm:grid-cols-3">
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
          </div>
        ) : status.isError ? (
          <ErrorState className="py-6" error={status.error} onRetry={() => status.refetch()} title="Retention status is unavailable" />
        ) : (
          <RetentionStatusGrid status={status.data} />
        )}
      </SettingsSection>

      <ProtectionSection project={project} />

      <LowerRetentionDialog
        cutoff={cutoff}
        days={days}
        doomed={doomed}
        error={save.error instanceof ApiRequestError && save.error.code === 'confirmation_required' ? save.error.message : null}
        onConfirm={(slug) => save.mutate(slug)}
        onOpenChange={(open) => {
          setConfirmOpen(open);
          if (!open) save.reset();
        }}
        open={confirmOpen}
        pending={save.isPending}
        project={project}
      />
    </div>
  );
}

function DoomedCount({ count, loading, error }: { count: number | undefined; loading: boolean; error: boolean }) {
  if (count !== undefined)
    return (
      <span>
        That is <span className="font-semibold tabular-nums">{pluralize(count, 'event')}</span>
        {count === 0 ? ': nothing is old enough yet.' : '.'}
      </span>
    );
  if (loading)
    return (
      <span className="inline-flex items-center gap-1 text-muted-foreground">
        <Loader2Icon className="size-3 animate-spin" /> Counting affected events…
      </span>
    );
  if (error) return <span className="text-muted-foreground">The number of affected events could not be counted.</span>;
  return null;
}

// The hourly run's background states (#268): deleting in ClickHouse while ingest and reads continue.
const RUN_LABEL: Record<string, string> = { staging: 'Preparing', materializing: 'Finishing', canceled: 'Skipped', failed: 'Failed' };

function RetentionStatusGrid({ status }: { status: RetentionStatus }) {
  const run = status.lastRun;
  // The storage limit deletes events whatever protection is on: said once a pause makes it the only limit left.
  const storage = status.purgePaused ? status.storageExpiryFrom : null;
  return (
    <dl className="grid gap-x-6 gap-y-5 sm:grid-cols-3">
      <StatusItem
        detail={
          storage ? (
            <span data-testid="storage-limit">
              Deleted from <Timestamp format="date" iso={storage} /> despite the pause: events are stored for at most{' '}
              {formatNumber(status.storageLimitDays ?? EVENT_STORAGE_LIMIT_DAYS)} days.
            </span>
          ) : null
        }
        label="Oldest event"
      >
        {status.oldestEventAt ? (
          <Timestamp format="date" iso={status.oldestEventAt} />
        ) : (
          <span className="font-normal text-muted-foreground">No events stored</span>
        )}
      </StatusItem>
      <StatusItem
        detail={
          !run ? null : run.error ? (
            <span className="text-destructive">{run.error}</span>
          ) : run.status === 'running' ? (
            <span data-testid="purge-running">
              Removing events from before <Timestamp format="date" iso={run.cutoff} />
            </span>
          ) : run.deletedEvents ? (
            `Removed ${pluralize(run.deletedEvents, 'event')}`
          ) : null
        }
        label="Last deletion"
      >
        {!run ? (
          <span className="font-normal text-muted-foreground">None yet</span>
        ) : run.status === 'running' ? (
          <>
            <Loader2Icon aria-hidden className="size-3.5 animate-spin text-muted-foreground motion-reduce:animate-none" />
            <span>
              Started <Timestamp format="relative" iso={run.startedAt} />
            </span>
          </>
        ) : (
          <>
            {RUN_LABEL[run.status] ? <span className={run.status === 'failed' ? 'text-destructive' : undefined}>{RUN_LABEL[run.status]}</span> : null}
            <Timestamp format="relative" iso={run.finishedAt ?? run.startedAt} />
          </>
        )}
      </StatusItem>
      <NextPurge at={status.nextPurgeAt} paused={status.purgePaused} running={run?.status === 'running'} />
    </dl>
  );
}

function LowerRetentionDialog({
  open,
  onOpenChange,
  project,
  days,
  cutoff,
  doomed,
  onConfirm,
  pending,
  error,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: Project;
  days: number;
  cutoff: Date;
  doomed: number | undefined;
  onConfirm: (slug: string) => void;
  pending: boolean;
  error: string | null;
}) {
  const [typed, setTyped] = useState('');
  const matches = typed.trim() === project.slug;
  return (
    <AlertDialog
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setTyped('');
      }}
      open={open}
    >
      <AlertDialogContent className="sm:max-w-md">
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (matches) onConfirm(typed.trim());
          }}
        >
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <TriangleAlertIcon />
            </AlertDialogMedia>
            <AlertDialogTitle>{doomed ? `Permanently delete ${pluralize(doomed, 'event')}?` : 'Permanently delete older events?'}</AlertDialogTitle>
            <AlertDialogDescription>
              Lowering <span className="font-medium text-foreground">{project.name}</span> from {formatRetention(project.retentionDays)} to{' '}
              {formatRetention(days)} deletes every event before{' '}
              <Timestamp className="font-medium text-foreground" format="full" iso={cutoff.toISOString()} />. They cannot be recovered.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="confirm-slug">
              Type <span className="font-mono font-semibold">{project.slug}</span> to confirm
            </Label>
            <Input autoComplete="off" autoFocus id="confirm-slug" onChange={(e) => setTyped(e.target.value)} spellCheck={false} value={typed} />
            {error ? <p className="text-destructive text-xs">{error}</p> : null}
          </div>
          <PendingHint pending={pending} slow="Deleting events older than the new window…" slower="Large projects can take several minutes." />
          <AlertDialogFooter>
            <AlertDialogCancel type="button">Keep {formatRetention(project.retentionDays)}</AlertDialogCancel>
            <Button disabled={!matches} loading={pending} type="submit" variant="destructive">
              Delete and lower to {formatRetention(days)}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
