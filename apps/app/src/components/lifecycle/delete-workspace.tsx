import { heldProjectsSchema, type MeResponse, type WorkspaceDeletion } from '@logbird/contracts';
import { ErrorState } from '@logbird/ui/components/states';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@logbird/ui/components/ui/alert-dialog';
import { Button } from '@logbird/ui/components/ui/button';
import { Input } from '@logbird/ui/components/ui/input';
import { Label } from '@logbird/ui/components/ui/label';
import { Progress } from '@logbird/ui/components/ui/progress';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Trash2Icon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { SettingsSection } from '@/components/settings-section';
import { ApiRequestError, errorMessage } from '@/lib/api/errors';
import { lifecycleApi, readWorkspaceDeletion, workspaceDeletionKey } from '@/lib/api/lifecycle';
import { meQuery, shouldRetry } from '@/lib/api/queries';
import { forgetWorkspace } from '@/lib/session';

interface Workspace {
  id: string;
  name: string;
  slug: string;
}

/** The projects a refused deletion names: each still has a lock, pause or export approval. Null for any other failure. */
export function heldProjects(error: unknown): { id: string; name: string }[] | null {
  if (!(error instanceof ApiRequestError) || error.code !== 'project_held') return null;
  const details = heldProjectsSchema.safeParse(error.details);
  return details.success ? details.data.projects : null;
}

/** Records the accepted deletion, so the workspace pages switch to its progress. */
function useAccepted(workspace: Workspace) {
  const queryClient = useQueryClient();
  return (deletion: WorkspaceDeletion) => {
    queryClient.setQueryData(workspaceDeletionKey(workspace.id), deletion);
    queryClient.setQueryData<MeResponse>(meQuery().queryKey, (me) =>
      me
        ? {
            ...me,
            organizations: me.organizations.map((o) => (o.id === workspace.id ? { ...o, deletionRequestedAt: deletion.requestedAt } : o)),
          }
        : me,
    );
  };
}

/** Workspace deletion, for its owners: the slug typed exactly, and no way back once it starts. */
export function DeleteWorkspaceSection({ workspace }: { workspace: Workspace }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const accepted = useAccepted(workspace);
  const remove = useMutation({
    mutationFn: (slug: string) => lifecycleApi.deleteWorkspace(slug),
    onSuccess: accepted,
    onError: (error) => {
      if (heldProjects(error)) setOpen(false);
    },
  });
  const held = heldProjects(remove.error);
  const matches = typed === workspace.slug;
  return (
    <>
      <SettingsSection
        description="Permanently deletes every project, event and API key in this workspace, and removes all its members."
        footer={
          <Button
            onClick={() => {
              setTyped('');
              setOpen(true);
            }}
            ref={button}
            size="sm"
            variant="destructive"
          >
            <Trash2Icon />
            Delete workspace…
          </Button>
        }
        title="Delete workspace"
        tone="danger"
      >
        {held ? (
          <div className="flex flex-col gap-2 text-sm" data-testid="held-projects" role="alert">
            <p>Nothing was deleted. Release the deletion protection on these projects first:</p>
            <ul className="flex flex-col gap-1">
              {held.map((project) => (
                <li key={project.id}>
                  <Link className="underline underline-offset-4" params={{ projectId: project.id }} to="/p/$projectId/settings/retention">
                    <bdi>{project.name}</bdi>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </SettingsSection>
      <AlertDialog
        onOpenChange={(next) => {
          if (remove.isPending) return;
          setOpen(next);
          if (next) remove.reset();
        }}
        open={open}
      >
        <AlertDialogContent className="sm:max-w-md" finalFocus={button} initialFocus={input}>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (matches && !remove.isPending) remove.mutate(typed);
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle>Delete {workspace.name}?</AlertDialogTitle>
              <AlertDialogDescription>
                Every project and event is permanently deleted and all API keys stop working. You cannot stop it once it starts.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="delete-workspace-slug">
                Type <span className="font-mono font-semibold">{workspace.slug}</span> to confirm
              </Label>
              <Input
                aria-describedby={remove.isError && !held ? 'delete-workspace-error' : undefined}
                autoComplete="off"
                id="delete-workspace-slug"
                onChange={(event) => setTyped(event.target.value)}
                ref={input}
                spellCheck={false}
                value={typed}
              />
              {remove.isError && !held ? (
                <p className="text-destructive text-sm" id="delete-workspace-error" role="alert">
                  {errorMessage(remove.error)}
                </p>
              ) : null}
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={remove.isPending} type="button">
                Cancel
              </AlertDialogCancel>
              <Button disabled={!matches} loading={remove.isPending} type="submit" variant="destructive">
                Delete workspace
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

const POLL_MS = 3000;

/** What the reader can expect, from the deletion's status and the code of its last failed attempt. */
export function deletionNote({ status, error }: Pick<WorkspaceDeletion, 'status' | 'error'>): string {
  if (status === 'failed') return 'The deletion stopped before it finished. Retry it, or ask whoever runs Logbird to check the server.';
  if (status === 'pending' && (error === 'ingest_pending' || error === 'maintenance_pending' || error === 'project_busy'))
    return 'Waiting for recent events to finish saving. The deletion then continues by itself.';
  if (status === 'pending' && error) return 'The last attempt did not finish. Logbird retries by itself.';
  return 'This can take several minutes. You can leave this page.';
}

/** Stands in for the workspace's settings while it is being deleted: every other workspace page refuses to load. */
export function WorkspaceDeletionProgress({ workspace, userId }: { workspace: Workspace; userId: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const accepted = useAccepted(workspace);
  const key = workspaceDeletionKey(workspace.id);
  const deletion = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => readWorkspaceDeletion(queryClient.getQueryData<WorkspaceDeletion>(key)?.id, signal),
    refetchInterval: ({ state }) => (state.data?.status === 'completed' || state.data?.status === 'failed' ? false : POLL_MS),
    retry: shouldRetry,
  });
  const retry = useMutation({
    mutationFn: () => lifecycleApi.deleteWorkspace(workspace.slug),
    onSuccess: accepted,
    onError: (error) => toast.error('Could not retry the deletion', { description: errorMessage(error) }),
  });
  const completed = deletion.data?.status === 'completed';
  // Another owner asked for it: once the workspace is gone this person can no longer read the deletion.
  const gone = deletion.error instanceof ApiRequestError && (deletion.error.isForbidden || deletion.error.isNotFound);
  useEffect(() => {
    if (!completed && !gone) return;
    if (completed) {
      forgetWorkspace(userId, workspace.id);
      toast.success(`${workspace.name} deleted`);
    }
    // Everything cached belongs to the deleted workspace. `/` opens another one, or onboarding.
    queryClient.clear();
    navigate({ to: '/', replace: true });
  }, [completed, gone, navigate, queryClient, userId, workspace.id, workspace.name]);

  if (deletion.isError && !gone && !deletion.data)
    return <ErrorState error={deletion.error} onRetry={() => deletion.refetch()} title="Could not load the deletion" />;
  if (!deletion.data || completed || gone) return <Skeleton className="h-32 w-full rounded-xl" />;
  const { projects, status } = deletion.data;
  return (
    <SettingsSection
      action={
        status === 'failed' ? (
          <Button loading={retry.isPending} onClick={() => retry.mutate()} size="sm" variant="destructive">
            Retry deletion
          </Button>
        ) : undefined
      }
      description={<span role="status">{deletionNote(deletion.data)}</span>}
      title={status === 'failed' ? `${workspace.name} was not fully deleted` : `Deleting ${workspace.name}`}
    >
      {projects.total > 0 ? (
        <div className="flex flex-col gap-2">
          <Progress aria-label="Projects deleted" max={projects.total} value={projects.deleted} />
          <span className="text-muted-foreground text-sm tabular-nums">
            {projects.deleted} of {projects.total} projects deleted
          </span>
        </div>
      ) : null}
    </SettingsSection>
  );
}
