import { StableText } from '@logbird/ui/components/stable-text';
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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate, useRouter } from '@tanstack/react-router';
import { HourglassIcon, Trash2Icon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { DisabledReason } from '@/components/admin-gate';
import { SAFEGUARD_COPY } from '@/components/lifecycle/protection';
import { PendingHint } from '@/components/pending-hint';
import { SettingsSection } from '@/components/settings-section';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { deletionHolds, safeguardsQuery } from '@/lib/api/lifecycle';
import { keys, projectQuery } from '@/lib/api/queries';
import { ADMINS_ONLY_HINT, useCan } from '@/lib/permissions';
import { type DeleteBlock, deleteBlock, deleteBlockedMessage, secondsUntil } from '@/lib/project-delete';

export const Route = createFileRoute('/_authed/_workspace/p/$projectId/settings/danger')({
  head: () => ({ meta: [{ title: 'Danger zone · Project settings · Logbird' }] }),
  staticData: { crumb: 'Danger zone' },
  component: DangerZone,
});

function DangerZone() {
  const { projectId } = Route.useParams();
  const project = useQuery(projectQuery(projectId));
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const slugInput = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState('');
  const manage = useCan()('project.delete');
  // The server refuses a deletion under a lock or pause whatever this page knows; a failed read does not block the button.
  const safeguards = useQuery(safeguardsQuery(projectId));
  const hold = deletionHolds(safeguards.data)[0];
  /** Set when the server refused because writes were still settling (503 ingest_pending / maintenance_pending). */
  const [block, setBlock] = useState<DeleteBlock | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (block === null) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [block]);
  const remove = useMutation({
    // The confirmed slug travels with the request, so a retry does not depend on the input still holding it.
    mutationFn: (slug: string) => api.projects.remove(projectId, slug),
    onMutate: () => setBlock(null),
    onSuccess: async () => {
      setOpen(false);
      // The deletion keeps running if the person left this page meanwhile: only bring them home when they are still
      // inside the deleted project (its pages would 404 now).
      const stillHere = router.state.location.pathname.startsWith(`/p/${projectId}`);
      toast.success(`Deleted ${project.data?.name}`);
      // Leave first, then drop the deleted project's cache: mounted project pages would otherwise refetch it into 404s.
      if (stillHere) await navigate({ to: '/' });
      queryClient.removeQueries({ queryKey: keys.project(projectId) });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: keys.projects, exact: true }),
        // Each workspace's own list too (`workspaceProjectsQuery`): the workspace pages read it to offer a first project.
        queryClient.invalidateQueries({ queryKey: [...keys.projects, 'workspace'] }),
      ]);
    },
    onError: (error, slug) => {
      const refused = deleteBlock(error);
      if (refused === null) {
        // A lock or pause placed since this page loaded refuses it: show it.
        queryClient.invalidateQueries({ queryKey: safeguardsQuery(projectId).queryKey });
        toast.error('Could not delete the project', { description: errorMessage(error) });
        return;
      }
      // Nothing was deleted. Keep (or reopen) the dialog with the confirmation filled in and a retry button.
      setNow(Date.now());
      setBlock(refused);
      setTyped(slug);
      setOpen(true);
    },
  });
  const waitLeft = block === null ? 0 : secondsUntil(block.retryAt, now);

  if (!project.data) return <Skeleton className="h-40 w-full rounded-xl" />;
  const p = project.data;
  const matches = typed.trim() === p.slug;

  return (
    <div className="flex flex-col gap-5">
      <SettingsSection
        description={
          hold ? (
            <>
              {SAFEGUARD_COPY[hold.kind].name} is on.{' '}
              <Link className="text-foreground underline underline-offset-4" params={{ projectId }} to="/p/$projectId/settings/retention">
                Release it
              </Link>{' '}
              before deleting this project.
            </>
          ) : (
            'Permanently deletes this project and all its events. Its API keys stop working.'
          )
        }
        footer={
          hold ? undefined : (
            <DisabledReason reason={manage ? null : ADMINS_ONLY_HINT}>
              <Button disabled={!manage || safeguards.isPending} onClick={() => setOpen(true)} ref={deleteButton} size="sm" variant="destructive">
                <Trash2Icon />
                Delete project…
              </Button>
            </DisabledReason>
          )
        }
        title="Delete project"
        tone="danger"
      />
      <AlertDialog
        onOpenChange={(next) => {
          setOpen(next);
          if (!next && !remove.isPending) {
            setTyped('');
            setBlock(null);
          }
        }}
        open={open && manage}
      >
        <AlertDialogContent className="sm:max-w-md" finalFocus={deleteButton} initialFocus={slugInput}>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (matches && waitLeft === 0) remove.mutate(typed.trim());
            }}
          >
            <AlertDialogHeader>
              <AlertDialogMedia className="bg-destructive/10 text-destructive">
                <Trash2Icon />
              </AlertDialogMedia>
              <AlertDialogTitle>Delete {p.name}?</AlertDialogTitle>
              <AlertDialogDescription>Every event, key and saved view in this project is permanently deleted.</AlertDialogDescription>
            </AlertDialogHeader>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="delete-slug">
                Type <span className="font-mono font-semibold">{p.slug}</span> to confirm
              </Label>
              <Input
                autoComplete="off"
                id="delete-slug"
                onChange={(e) => setTyped(e.target.value)}
                ref={slugInput}
                spellCheck={false}
                value={typed}
              />
            </div>
            {/* The live region exists (empty) from the moment the dialog opens, so text inserted later is announced. Static
                text: announced when refused and once when the wait is over, never every second. */}
            <p
              className={
                block !== null && !remove.isPending ? 'flex items-start gap-2 rounded-lg bg-outcome-denied/[0.07] px-3 py-2.5 text-sm' : 'sr-only'
              }
              data-testid="delete-retry-notice"
              role="status"
            >
              {block !== null && !remove.isPending ? (
                <>
                  <HourglassIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-outcome-denied" />
                  <span>{deleteBlockedMessage(block, waitLeft > 0)}</span>
                </>
              ) : null}
            </p>
            <PendingHint
              pending={remove.isPending}
              slow={`Deleting ${p.name}: removing its events, keys and saved views…`}
              slower="This can take several minutes. You can leave this page."
            />
            <AlertDialogFooter>
              {/* While deleting, this only hides the dialog: the request keeps running. */}
              <AlertDialogCancel type="button">
                <StableText reserve={['Cancel', 'Hide']}>{remove.isPending ? 'Hide' : 'Cancel'}</StableText>
              </AlertDialogCancel>
              <Button
                className="tabular-nums"
                data-testid="delete-project-submit"
                disabled={!matches || waitLeft > 0}
                loading={remove.isPending}
                type="submit"
                variant="destructive"
              >
                {block === null ? (
                  'Delete project'
                ) : (
                  // The countdown ticks every second: reserve its widest form so the button (and Cancel) hold still.
                  <StableText reserve={['Try again', `Try again in ${'0'.repeat(Math.max(2, String(waitLeft).length))} s`]}>
                    {waitLeft > 0 ? `Try again in ${waitLeft} s` : 'Try again'}
                  </StableText>
                )}
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
