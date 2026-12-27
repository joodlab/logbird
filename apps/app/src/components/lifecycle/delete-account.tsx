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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Trash2Icon } from 'lucide-react';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { SettingsSection } from '@/components/settings-section';
import { errorMessage } from '@/lib/api/errors';
import { accountDeletionQuery, lifecycleApi } from '@/lib/api/lifecycle';
import { workspaceList } from '@/lib/session';

/** Account deletion: the email typed, then a code sent to it. Refused while the person is a workspace's only owner. */
export function DeleteAccountSection({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const preview = useQuery(accountDeletionQuery(userId));
  const blockers = preview.data?.blockers ?? [];
  const deleting = blockers.filter((b) => b.deletionRequestedAt !== null).map((b) => b.name);
  const owned = blockers.filter((b) => b.deletionRequestedAt === null).map((b) => b.name);
  if (preview.isError)
    return (
      <SettingsSection title="Delete account" tone="danger">
        <ErrorState error={preview.error} onRetry={() => preview.refetch()} size="sm" title="Could not check your account" />
      </SettingsSection>
    );
  return (
    <>
      <SettingsSection
        description={
          blockers.length ? (
            <span className="flex flex-col gap-1" data-testid="account-blockers">
              {owned.length ? (
                <span>You are the only owner of {workspaceList(owned)}. Make another member an owner, or delete the workspace, first.</span>
              ) : null}
              {deleting.length ? <span>Wait until {workspaceList(deleting)} is deleted.</span> : null}
            </span>
          ) : (
            'Permanently deletes your account and removes you from every workspace. Workspaces and their events stay.'
          )
        }
        footer={
          <Button disabled={!preview.data || blockers.length > 0} onClick={() => setOpen(true)} ref={button} size="sm" variant="destructive">
            <Trash2Icon />
            Delete account…
          </Button>
        }
        title="Delete account"
        tone="danger"
      />
      {preview.data ? <DeleteAccountDialog button={button} email={preview.data.email} onOpenChange={setOpen} open={open} /> : null}
    </>
  );
}

function DeleteAccountDialog({
  email,
  open,
  onOpenChange,
  button,
}: {
  email: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  button: React.RefObject<HTMLButtonElement | null>;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const input = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState('');
  const [code, setCode] = useState('');
  const send = useMutation({ mutationFn: lifecycleApi.sendAccountCode });
  // Its own mutation: the code field stays open while another code is on its way.
  const resend = useMutation({
    mutationFn: lifecycleApi.sendAccountCode,
    onSuccess: () => toast.success('New code sent'),
    onError: (failure) => toast.error('Could not send a new code', { description: errorMessage(failure) }),
  });
  const remove = useMutation({
    mutationFn: lifecycleApi.deleteAccount,
    onSuccess: async () => {
      toast.success('Account deleted');
      await navigate({ to: '/login', replace: true });
      queryClient.clear();
    },
    // Another member may have left meanwhile, which makes this person the last owner: check again.
    onError: () => queryClient.invalidateQueries({ queryKey: ['account-deletion'] }),
  });
  const matches = typed.trim().toLowerCase() === email.toLowerCase();
  const sent = send.isSuccess;
  const error = remove.error ?? send.error;
  return (
    <AlertDialog
      onOpenChange={(next) => {
        if (remove.isPending) return;
        onOpenChange(next);
        if (next) return;
        setTyped('');
        setCode('');
        send.reset();
        remove.reset();
      }}
      open={open}
    >
      <AlertDialogContent className="sm:max-w-md" finalFocus={button} initialFocus={input}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!matches || remove.isPending || send.isPending) return;
            if (!sent) send.mutate();
            else if (code.length === 6) remove.mutate({ confirm: typed.trim(), code });
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Delete your account?</AlertDialogTitle>
            <AlertDialogDescription>You cannot undo this.</AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="delete-account-email">
              <span>
                Type <span className="font-semibold">{email}</span> to confirm
              </span>
            </Label>
            <Input
              autoCapitalize="none"
              autoComplete="off"
              id="delete-account-email"
              onChange={(event) => setTyped(event.target.value)}
              readOnly={sent}
              ref={input}
              spellCheck={false}
              value={typed}
            />
          </div>
          {sent ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="delete-account-code">6-digit code from the email we sent you</Label>
              <div className="flex gap-2">
                <Input
                  aria-describedby={error ? 'delete-account-error' : undefined}
                  autoComplete="one-time-code"
                  autoFocus
                  id="delete-account-code"
                  inputMode="numeric"
                  maxLength={6}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))}
                  value={code}
                />
                <Button loading={resend.isPending} onClick={() => resend.mutate()} type="button" variant="outline">
                  Send new code
                </Button>
              </div>
            </div>
          ) : null}
          {error ? (
            <p className="text-destructive text-sm" id="delete-account-error" role="alert">
              {errorMessage(error)}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending} type="button">
              Cancel
            </AlertDialogCancel>
            {sent ? (
              <Button disabled={!matches || code.length !== 6} loading={remove.isPending} type="submit" variant="destructive">
                Delete account
              </Button>
            ) : (
              <Button disabled={!matches} loading={send.isPending} type="submit">
                Email me a code
              </Button>
            )}
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
