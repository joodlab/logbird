import { CopyValue } from '@logbird/ui/components/copy-button';
import { PageHeader } from '@logbird/ui/components/page-header';
import { Button } from '@logbird/ui/components/ui/button';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { Loader2Icon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { NameForm } from '@/components/account/name-form';
import { UserAvatar } from '@/components/account/user-avatar';
import { DeleteAccountSection } from '@/components/lifecycle/delete-account';
import { SettingsSection } from '@/components/settings-section';
import { AppShell } from '@/components/shell/app-shell';
import { TimeZoneSetting } from '@/components/time-zone-control';
import { meQuery } from '@/lib/api/queries';
import { lastProject } from '@/lib/session';
import { displayName } from '@/lib/user';

export const Route = createFileRoute('/_authed/_workspace/account')({
  staticData: { crumb: 'Account' },
  head: () => ({ meta: [{ title: 'Account · Logbird' }] }),
  component: AccountPage,
});

function AccountPage() {
  const { me: initialMe, workspace } = Route.useRouteContext();
  const me = useQuery({ ...meQuery(), initialData: initialMe });
  const user = me.data.user;
  const [preview, setPreview] = useState<string | null>(null);
  const shown = { ...user, name: preview ?? user.name };
  // Keep the project nav in the sidebar when coming from a project.
  const projectId = typeof window === 'undefined' ? undefined : (lastProject() ?? undefined);
  const inWorkspace = me.data.organizations.some((o) => o.id === workspace.id);
  return (
    <AppShell projectId={inWorkspace ? projectId : undefined}>
      <div className="flex w-full max-w-4xl flex-col gap-5 p-4 sm:p-6">
        <PageHeader title="Account" />
        <SettingsSection title="Profile">
          <div className="flex items-center gap-3">
            <UserAvatar size="lg" user={shown} />
            <span className="min-w-0 truncate font-medium" dir="auto">
              {displayName(shown)}
            </span>
          </div>
          <NameForm
            actions={({ dirty, submitting, canSubmit, reset }) => (
              <div className="-mx-5 -mb-5 flex items-center justify-end gap-2 border-t bg-muted/30 px-5 py-3">
                {dirty ? (
                  <Button
                    onClick={() => {
                      reset();
                      setPreview(null);
                    }}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    Discard
                  </Button>
                ) : null}
                <Button disabled={!dirty || submitting || !canSubmit} size="sm" type="submit">
                  {submitting ? <Loader2Icon className="animate-spin" /> : null}
                  Save name
                </Button>
              </div>
            )}
            initial={user.name ?? ''}
            key={user.name}
            onChange={setPreview}
            onSaved={() => {
              setPreview(null);
              toast.success('Name updated');
            }}
          />
        </SettingsSection>
        <SettingsSection title="Time zone">
          <TimeZoneSetting />
        </SettingsSection>
        <SettingsSection description="You sign in with a one-time code sent to this address." title="Sign-in email">
          <div className="flex max-w-md flex-col gap-1.5">
            <CopyValue value={user.email} />
          </div>
        </SettingsSection>
        <DeleteAccountSection userId={user.id} />
      </div>
    </AppShell>
  );
}
