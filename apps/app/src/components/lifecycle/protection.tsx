import { EVENT_STORAGE_LIMIT_DAYS, type Safeguard, type SafeguardKind } from '@logbird/contracts';
import { ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { useConfirm } from '@logbird/ui/components/ui/confirm';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@logbird/ui/components/ui/dialog';
import { Input } from '@logbird/ui/components/ui/input';
import { Label } from '@logbird/ui/components/ui/label';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { SettingsSection } from '@/components/settings-section';
import { Timestamp } from '@/components/timestamp';
import { errorMessage } from '@/lib/api/errors';
import { activeSafeguards, lifecycleApi, type ReleaseStep, safeguardsQuery } from '@/lib/api/lifecycle';
import { keys } from '@/lib/api/queries';
import { formatNumber } from '@/lib/format';
import { hasRole, useOrganization } from '@/lib/organization';
import { useCan } from '@/lib/permissions';

type RetentionSafeguard = Exclude<SafeguardKind, 'export_approval'>;

export const SAFEGUARD_COPY: Record<SafeguardKind, { name: string; effect: string; released: string }> = {
  retention_lock: {
    name: 'Retention lock',
    effect: 'Retention cannot be lowered and the project cannot be deleted. Expired events are still deleted.',
    released: 'Owners and admins can then lower retention or delete the project.',
  },
  retention_pause: {
    name: 'Retention pause',
    effect: 'Expired events are kept. Retention cannot be lowered and the project cannot be deleted.',
    released: 'Events that expired during the pause are permanently deleted within about an hour.',
  },
  export_approval: {
    name: 'Export approval',
    effect: 'Every export needs approval from another owner or admin.',
    released: 'Exports then no longer need approval.',
  },
};
/**
 * What the console can place. An export approval rule is only shown and released here: placing one would block every
 * console export while the console has no screen to request approval.
 */
const PLACEABLE: readonly RetentionSafeguard[] = ['retention_lock', 'retention_pause'];
const ADD_LABEL: Record<RetentionSafeguard, string> = { retention_lock: 'Lock retention', retention_pause: 'Pause retention' };

/** Where a release stands for this reader. Two different owners take part: one requests it, another confirms it. */
export function releaseState(safeguard: Pick<Safeguard, 'releaseRequestedBy'>, me: { id: string; owner: boolean }) {
  if (!safeguard.releaseRequestedBy) return me.owner ? 'can_request' : 'active';
  if (!me.owner) return 'waiting';
  return safeguard.releaseRequestedBy.id === me.id ? 'requested_by_me' : 'can_confirm';
}

/** A project's retention lock, retention pause and export approval rule: what is active, placing one, releasing one. */
export function ProtectionSection({ project }: { project: { id: string; name: string } }) {
  const list = useQuery(safeguardsQuery(project.id));
  const [placing, setPlacing] = useState<RetentionSafeguard | null>(null);
  const can = useCan();
  const { owners, org } = useOrganization();
  const manage = can('retention.manage');
  const oneOwner = Boolean(org.data) && owners < 2;
  const active = activeSafeguards(list.data);
  const available = PLACEABLE.filter((kind) => !active.some((s) => s.kind === kind));

  return (
    <SettingsSection help="Releasing a lock or pause takes two workspace owners: one requests it, another confirms." title="Deletion protection">
      {list.isPending ? (
        <div className="flex flex-col gap-5">
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
      ) : list.isError ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} size="sm" title="Could not load deletion protection" />
      ) : (
        <ul className="flex flex-col gap-5" data-testid="safeguards">
          {active.map((safeguard) => (
            <ActiveSafeguard key={safeguard.id} oneOwner={oneOwner} project={project} safeguard={safeguard} />
          ))}
          {available.map((kind) => (
            <li className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6" key={kind}>
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium text-sm">{SAFEGUARD_COPY[kind].name}</span>
                <span className="text-muted-foreground text-sm">{SAFEGUARD_COPY[kind].effect}</span>
              </div>
              {manage ? (
                <Button className="self-start sm:w-32 sm:self-auto" onClick={() => setPlacing(kind)} size="sm" variant="outline">
                  {ADD_LABEL[kind]}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <PlaceSafeguardDialog kind={placing} onClose={() => setPlacing(null)} oneOwner={oneOwner} project={project} />
    </SettingsSection>
  );
}

function useRefreshProtection(projectId: string) {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: safeguardsQuery(projectId).queryKey }),
      queryClient.invalidateQueries({ queryKey: [...keys.project(projectId), 'retention'] }),
    ]);
}

const RELEASE_ERROR: Record<ReleaseStep, string> = {
  request: 'Could not request the release',
  withdraw: 'Could not withdraw the request',
  confirm: 'Could not release it',
};

function ActiveSafeguard({ project, safeguard, oneOwner }: { project: { id: string; name: string }; safeguard: Safeguard; oneOwner: boolean }) {
  const confirm = useConfirm();
  const refresh = useRefreshProtection(project.id);
  const { me } = useOrganization();
  const { role } = useCan();
  const copy = SAFEGUARD_COPY[safeguard.kind];
  const state = releaseState(safeguard, { id: me.data?.user.id ?? '', owner: hasRole(role, 'owner') });
  const change = useMutation({
    mutationFn: (step: ReleaseStep) => lifecycleApi.changeRelease(project.id, safeguard.id, step),
    onSuccess: (_, step) => {
      if (step === 'confirm') toast.success(`${copy.name} released`);
    },
    onError: (error, step) => toast.error(RELEASE_ERROR[step], { description: errorMessage(error) }),
    // Another owner may have acted first: show what is true now, after a refusal too.
    onSettled: refresh,
  });
  const release = async () => {
    const ok = await confirm({
      title: `Release the ${copy.name.toLowerCase()} on ${project.name}?`,
      description: copy.released,
      confirmLabel: `Release ${copy.name.toLowerCase()}`,
      destructive: true,
    });
    if (ok) change.mutate('confirm');
  };
  const requester = safeguard.releaseRequestedBy?.name || 'An owner';
  return (
    <li
      className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6"
      data-kind={safeguard.kind}
      data-testid="active-safeguard"
    >
      <div className="flex min-w-0 flex-col gap-0.5 text-sm">
        <span className="font-medium">{copy.name} is on</span>
        <span className="text-muted-foreground">{copy.effect}</span>
        <span className="wrap-anywhere text-muted-foreground" dir="auto">
          Reason: <span className="text-foreground">{safeguard.reason}</span>
        </span>
        <span className="text-muted-foreground">
          Added by <bdi>{safeguard.createdBy.name || 'a former member'}</bdi> on <Timestamp format="date" iso={safeguard.createdAt} />
        </span>
        {state === 'requested_by_me' ? <span className="mt-1">You requested its release. Another owner must confirm it.</span> : null}
        {state === 'waiting' ? (
          <span className="mt-1">
            <bdi>{requester}</bdi> requested its release. Another owner must confirm it.
          </span>
        ) : null}
        {state === 'can_confirm' ? (
          <span className="mt-1">
            <bdi>{requester}</bdi> requested its release.
          </span>
        ) : null}
        {oneOwner && (state === 'can_request' || state === 'requested_by_me') ? (
          <span className="mt-1">
            Releasing it takes two owners.{' '}
            <Link className="underline underline-offset-4" to="/workspace/members">
              Add an owner
            </Link>
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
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
    </li>
  );
}

/** The contract's bounds for a reason. */
const REASON = { min: 3, max: 500 } as const;

function PlaceSafeguardDialog({
  kind,
  project,
  oneOwner,
  onClose,
}: {
  kind: RetentionSafeguard | null;
  project: { id: string; name: string };
  oneOwner: boolean;
  onClose: () => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const refresh = useRefreshProtection(project.id);
  const [reason, setReason] = useState('');
  const place = useMutation({
    mutationFn: (body: { kind: RetentionSafeguard; reason: string }) => lifecycleApi.placeSafeguard(project.id, body),
    onSuccess: (placed) => {
      toast.success(`${SAFEGUARD_COPY[placed.kind].name} added`);
      close();
    },
    onSettled: refresh,
  });
  function close() {
    onClose();
    setReason('');
    place.reset();
  }
  const valid = reason.trim().length >= REASON.min;
  // The last kind stays rendered while the dialog closes.
  const [shown, setShown] = useState<RetentionSafeguard>('retention_lock');
  if (kind && kind !== shown) setShown(kind);
  return (
    <Dialog onOpenChange={(open) => (open || place.isPending ? undefined : close())} open={kind !== null}>
      <DialogContent className="sm:max-w-md" initialFocus={input}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (kind && valid && !place.isPending) place.mutate({ kind, reason: reason.trim() });
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {ADD_LABEL[shown]} for {project.name}?
            </DialogTitle>
            <DialogDescription>
              {SAFEGUARD_COPY[shown].effect}
              {shown === 'retention_pause'
                ? ` Logbird still deletes every event ${formatNumber(EVENT_STORAGE_LIMIT_DAYS)} days after it arrived. Export events you must keep longer.`
                : ''}{' '}
              {oneOwner ? 'Releasing it takes two workspace owners, and this workspace has one.' : 'Releasing it takes two workspace owners.'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={id}>Reason</Label>
            <Input
              aria-describedby={place.isError ? `${id}-error` : undefined}
              id={id}
              maxLength={REASON.max}
              minLength={REASON.min}
              onChange={(event) => setReason(event.target.value)}
              ref={input}
              required
              value={reason}
            />
            {place.isError ? (
              <p className="text-destructive text-sm" id={`${id}-error`} role="alert">
                {errorMessage(place.error)}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button disabled={place.isPending} onClick={close} type="button" variant="outline">
              Cancel
            </Button>
            <Button disabled={!valid} loading={place.isPending} type="submit">
              {ADD_LABEL[shown]}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
