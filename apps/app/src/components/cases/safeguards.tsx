import type { Safeguard } from '@logbird/contracts';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { useConfirm } from '@logbird/ui/components/ui/confirm';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@logbird/ui/components/ui/dialog';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type FormEvent, useId, useState } from 'react';
import { toast } from 'sonner';
import { releaseState, SAFEGUARD_COPY } from '@/components/lifecycle/protection';
import { Timestamp } from '@/components/timestamp';
import { errorMessage } from '@/lib/api/errors';
import { activeSafeguards, lifecycleApi, type ReleaseStep, safeguardsQuery } from '@/lib/api/lifecycle';
import { keys } from '@/lib/api/queries';
import { formatNumber } from '@/lib/format';
import { hasRole, useOrganization } from '@/lib/organization';
import { useCan } from '@/lib/permissions';
import { placeholderKeys } from '@/lib/placeholders';
import { REASON_ERROR, TextInput } from './parts';

/** The same keys the retention settings refresh, so a change made on either page shows on both. */
function useRefreshSafeguards(projectId: string) {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: safeguardsQuery(projectId).queryKey }),
      queryClient.invalidateQueries({ queryKey: [...keys.project(projectId), 'retention'] }),
    ]);
}

/** Whether the project has an active export approval rule. Undefined until the safeguards are read. */
export function useExportApproval(projectId: string) {
  const list = useQuery(safeguardsQuery(projectId));
  return list.data ? activeSafeguards(list.data).some((entry) => entry.kind === 'export_approval') : undefined;
}

/**
 * Every safeguard of the project, active and released. The export approval rule is placed and released here, next to
 * the requests it governs; a retention lock or pause is managed in the retention settings.
 */
export function Safeguards({ projectId, onRequire }: { projectId: string; onRequire: () => void }) {
  const list = useQuery(safeguardsQuery(projectId));
  const { isAdmin, ready } = useCan();
  const [showReleased, setShowReleased] = useState(false);
  if (list.isPending || !ready)
    return (
      <div aria-busy="true" className="flex flex-col gap-2">
        {placeholderKeys(2).map((key) => (
          <Skeleton className="h-20 w-full" key={key} />
        ))}
      </div>
    );
  if (list.isError) return <ErrorState error={list.error} onRetry={() => list.refetch()} title="Could not load safeguards" />;
  const active = activeSafeguards(list.data);
  const released = list.data.filter((entry) => entry.releasedAt !== null);
  return (
    <div className="flex flex-col gap-3">
      {active.length === 0 ? (
        <div className="rounded-xl border border-dashed">
          <EmptyState title="No safeguards on this project">
            {isAdmin ? (
              <Button onClick={onRequire} size="sm" variant="outline">
                Require export approval
              </Button>
            ) : null}
          </EmptyState>
        </div>
      ) : (
        <ul className="divide-y rounded-xl border bg-card shadow-xs" data-testid="safeguards">
          {active.map((safeguard) => (
            <SafeguardRow key={safeguard.id} projectId={projectId} safeguard={safeguard} />
          ))}
        </ul>
      )}
      {/* A lock or pause row links there itself. */}
      {isAdmin && active.every((entry) => entry.kind === 'export_approval') ? (
        <p className="text-muted-foreground text-sm" data-testid="retention-pointer">
          Lock or pause retention in{' '}
          <Link className="text-foreground underline underline-offset-4" params={{ projectId }} to="/p/$projectId/settings/retention">
            retention settings
          </Link>
          .
        </p>
      ) : null}
      {released.length === 0 ? null : showReleased ? (
        <ul className="divide-y rounded-xl border bg-card shadow-xs" data-testid="released-safeguards">
          {released.map((safeguard) => (
            <SafeguardRow key={safeguard.id} projectId={projectId} safeguard={safeguard} />
          ))}
        </ul>
      ) : (
        <Button className="self-start" onClick={() => setShowReleased(true)} size="sm" variant="ghost">
          Show released safeguards
        </Button>
      )}
    </div>
  );
}

function SafeguardRow({ projectId, safeguard }: { projectId: string; safeguard: Safeguard }) {
  const active = safeguard.releasedAt === null;
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-4" data-kind={safeguard.kind} data-testid="safeguard">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="text-sm">{SAFEGUARD_COPY[safeguard.kind].name}</p>
        <p className="wrap-anywhere text-muted-foreground text-sm" dir="auto">
          {safeguard.reason}
        </p>
        <p className="text-muted-foreground text-xs">
          Placed by <bdi>{safeguard.createdBy.name || 'a former member'}</bdi>, <Timestamp format="date" iso={safeguard.createdAt} />.
          {active ? null : (
            <>
              {' '}
              Released by <bdi>{safeguard.releasedBy?.name || 'an owner'}</bdi>, <Timestamp format="date" iso={safeguard.releasedAt} />.
            </>
          )}
        </p>
        {active && safeguard.storageLimitDays ? (
          <p className="text-muted-foreground text-xs" data-testid="storage-limit">
            Every event is still deleted {formatNumber(safeguard.storageLimitDays)} days after it arrived. Export what you must keep longer.
          </p>
        ) : null}
      </div>
      {active && safeguard.kind === 'export_approval' ? <ReleaseApproval projectId={projectId} safeguard={safeguard} /> : null}
      {active && safeguard.kind !== 'export_approval' ? (
        <Button
          className="shrink-0 self-start"
          render={<Link params={{ projectId }} to="/p/$projectId/settings/retention" />}
          size="sm"
          variant="outline"
        >
          Open retention settings
        </Button>
      ) : null}
    </li>
  );
}

const RELEASE_ERROR: Record<ReleaseStep, string> = {
  request: 'Could not request the release',
  withdraw: 'Could not withdraw the request',
  confirm: 'Could not release it',
};

/** Releasing the rule takes two workspace owners: one requests it, another confirms it. Either can withdraw the request. */
function ReleaseApproval({ projectId, safeguard }: { projectId: string; safeguard: Safeguard }) {
  const confirm = useConfirm();
  const refresh = useRefreshSafeguards(projectId);
  const { me, owners, org } = useOrganization();
  const { role } = useCan();
  const copy = SAFEGUARD_COPY.export_approval;
  const state = releaseState(safeguard, { id: me.data?.user.id ?? '', owner: hasRole(role, 'owner') });
  const oneOwner = Boolean(org.data) && owners < 2;
  const change = useMutation({
    mutationFn: (step: ReleaseStep) => lifecycleApi.changeRelease(projectId, safeguard.id, step),
    onSuccess: (_, step) => {
      if (step === 'confirm') toast.success(`${copy.name} released`);
    },
    onError: (error, step) => toast.error(RELEASE_ERROR[step], { description: errorMessage(error) }),
    // Another owner may have acted first: show what is true now, after a refusal too.
    onSettled: refresh,
  });
  const release = async () => {
    const ok = await confirm({
      title: 'Release the export approval rule?',
      description: copy.released,
      confirmLabel: 'Release export approval',
      destructive: true,
    });
    if (ok) change.mutate('confirm');
  };
  if (state === 'active') return null;
  return (
    <div className="flex shrink-0 flex-col gap-2 sm:items-end" data-state={state} data-testid="release-approval">
      {state === 'can_request' ? null : (
        <p className="text-sm">
          {state === 'requested_by_me' ? 'You' : <bdi>{safeguard.releaseRequestedBy?.name || 'An owner'}</bdi>} requested its release.
          {state === 'can_confirm' ? '' : ' Another owner must confirm it.'}
        </p>
      )}
      {oneOwner && (state === 'can_request' || state === 'requested_by_me') ? (
        <p className="text-sm">
          Releasing it takes two owners.{' '}
          <Link className="underline underline-offset-4" to="/workspace/members">
            Add an owner
          </Link>
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {state === 'can_request' && !oneOwner ? (
          <Button loading={change.isPending} onClick={() => change.mutate('request')} size="sm" variant="outline">
            Request release
          </Button>
        ) : null}
        {state === 'can_confirm' ? (
          <Button disabled={change.isPending} onClick={release} size="sm" variant="destructive">
            Release…
          </Button>
        ) : null}
        {state === 'requested_by_me' || state === 'can_confirm' ? (
          <Button disabled={change.isPending} onClick={() => change.mutate('withdraw')} size="sm" variant="outline">
            Withdraw request
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function RequireApprovalDialog({ projectId, open, onClose }: { projectId: string; open: boolean; onClose: () => void }) {
  const { owners, org } = useOrganization();
  const oneOwner = Boolean(org.data) && owners < 2;
  return (
    <Dialog onOpenChange={(next) => (next ? undefined : onClose())} open={open}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Require export approval</DialogTitle>
          <DialogDescription>
            {SAFEGUARD_COPY.export_approval.effect} Downloads from the Explorer need one too.{' '}
            {oneOwner
              ? 'Releasing the rule takes two workspace owners, and this workspace has one.'
              : 'Releasing the rule takes two workspace owners.'}
          </DialogDescription>
        </DialogHeader>
        {open ? <RequireForm onClose={onClose} projectId={projectId} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function RequireForm({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const id = useId();
  const refresh = useRefreshSafeguards(projectId);
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string | undefined>();
  const place = useMutation({
    mutationFn: () => lifecycleApi.placeSafeguard(projectId, { kind: 'export_approval', reason: reason.trim() }),
    onSuccess: () => {
      toast.success('Exports now need approval');
      onClose();
    },
    onSettled: refresh,
  });
  const submit = (submitted: FormEvent) => {
    submitted.preventDefault();
    const invalid = reason.trim().length < 3;
    setReasonError(invalid ? REASON_ERROR : undefined);
    if (!invalid) place.mutate();
  };
  return (
    <form className="flex flex-col gap-4" noValidate onSubmit={submit}>
      <TextInput error={reasonError} id={id} label="Reason" maxLength={500} onChange={setReason} value={reason} />
      {place.isError ? (
        <p className="text-destructive text-sm" role="alert">
          {errorMessage(place.error)}
        </p>
      ) : null}
      <DialogFooter>
        <Button onClick={onClose} type="button" variant="outline">
          Cancel
        </Button>
        <Button loading={place.isPending} type="submit">
          Require approval
        </Button>
      </DialogFooter>
    </form>
  );
}
