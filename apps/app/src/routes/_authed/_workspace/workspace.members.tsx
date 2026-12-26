import { CopyButton } from '@logbird/ui/components/copy-button';
import { ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { useConfirm } from '@logbird/ui/components/ui/confirm';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@logbird/ui/components/ui/dropdown-menu';
import { NativeSelect, NativeSelectOption } from '@logbird/ui/components/ui/native-select';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@logbird/ui/components/ui/tooltip';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { MoreHorizontalIcon } from 'lucide-react';
import { z } from 'zod';
import { UserAvatar } from '@/components/account/user-avatar';
import { InviteForm } from '@/components/members/invite-form';
import { InviteLinkPanel } from '@/components/members/invite-link-panel';
import { SettingsSection } from '@/components/settings-section';
import { Timestamp } from '@/components/timestamp';
import { WorkspaceLinkNotice } from '@/components/workspace-link-notice';
import {
  hasRole,
  invitationUrl,
  type OrgMember,
  ROLE_INFO,
  type Role,
  roleLabel,
  useInviteMember,
  useLeaveWorkspace,
  useMemberActions,
  useOrganization,
} from '@/lib/organization';
import { placeholderKeys } from '@/lib/placeholders';

export const Route = createFileRoute('/_authed/_workspace/workspace/members')({
  // `?workspace=<id>` from a link such as the member-joined email: the workspace it is about (#8).
  validateSearch: z.object({ workspace: z.string().optional().catch(undefined) }),
  staticData: { crumb: 'Members' },
  head: () => ({ meta: [{ title: 'Members · Workspace settings · Logbird' }] }),
  component: MembersSettings,
});

function MembersSettings() {
  const { workspace: linkedWorkspace } = Route.useSearch();
  const { workspace } = Route.useRouteContext();
  const { me, org, myRole, owners, canManage, pending } = useOrganization();
  const confirm = useConfirm();
  const { cancel, remove, changeRole } = useMemberActions();
  const resend = useInviteMember();
  const navigate = useNavigate();
  const leave = useLeaveWorkspace(() => navigate({ to: '/' }));
  const lastOwnerSelf = hasRole(org.data?.members.find((m) => m.userId === me.data?.user.id)?.role, 'owner') && owners <= 1;
  const members = [...(org.data?.members ?? [])].sort((a, b) => rank(a.role) - rank(b.role) || a.user.email.localeCompare(b.user.email));

  /** What I may do to this member. Mirrors better-auth's rules so we never offer an action it rejects. */
  const permissions = (m: OrgMember) => {
    const self = m.userId === me.data?.user.id;
    const lastOwner = hasRole(m.role, 'owner') && owners <= 1;
    const touchable = canManage && !self && (m.role !== 'owner' || myRole === 'owner');
    return { self, lastOwner, canChangeRole: touchable && !lastOwner, canRemove: touchable && !lastOwner };
  };

  const confirmRole = async (m: OrgMember, role: Role) => {
    if (role === m.role) return;
    const name = m.user.name || m.user.email;
    const ok = await confirm({
      title: `Make ${name} ${role === 'admin' || role === 'owner' ? 'an' : 'a'} ${roleLabel(role).toLowerCase()}?`,
      description:
        role === 'owner'
          ? 'Owners can do everything, including removing other owners and deleting projects with their events. You cannot undo this alone if they demote you.'
          : `${ROLE_INFO[role].label}s: ${ROLE_INFO[role].description.toLowerCase()}`,
      confirmLabel: `Make ${roleLabel(role).toLowerCase()}`,
      destructive: role === 'owner',
    });
    if (ok) changeRole.mutate({ member: m, role });
  };

  return (
    <div className="flex flex-col gap-5">
      {me.data ? <WorkspaceLinkNotice active={workspace} linked={linkedWorkspace} organizations={me.data.organizations} /> : null}
      {canManage ? (
        <SettingsSection title="Invite people">
          {/* Explicit minmax(0,1fr) tracks + min-w-0: an implicit auto track grows to the untruncated invite URL on phones. */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 lg:gap-10">
            <div className="flex min-w-0 flex-col gap-3" data-testid="invite-by-email">
              <h3 className="flex h-(--control-size-compact) items-center font-medium text-sm">By email</h3>
              <InviteForm />
            </div>
            <InviteLinkPanel />
          </div>
        </SettingsSection>
      ) : null}

      <SettingsSection
        description={canManage ? undefined : 'Only owners and admins can invite people and change roles.'}
        help={
          <span className="flex flex-col gap-1">
            {(['owner', 'admin', 'member'] as Role[]).map((r) => (
              <span key={r}>
                {ROLE_INFO[r].label}: {ROLE_INFO[r].description}
              </span>
            ))}
          </span>
        }
        title="Members"
      >
        {org.isPending ? (
          <div className="flex flex-col gap-2">
            {placeholderKeys(3).map((k) => (
              <Skeleton className="h-14 w-full" key={k} />
            ))}
          </div>
        ) : org.isError ? (
          <ErrorState error={org.error} onRetry={() => org.refetch()} size="sm" />
        ) : (
          <ul className="divide-y" data-testid="members-list">
            {members.map((m) => {
              const p = permissions(m);
              const name = m.user.name || m.user.email;
              return (
                <li className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:gap-3" key={m.id}>
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <UserAvatar size="md" user={{ id: m.userId, name: m.user.name, email: m.user.email }} />
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-medium text-sm" dir="auto">
                        {name} {p.self ? <span className="font-normal text-muted-foreground">(you)</span> : null}
                      </span>
                      {m.user.name ? <span className="truncate text-muted-foreground text-xs">{m.user.email}</span> : null}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 ps-11 sm:ps-0">
                    {p.canChangeRole ? (
                      <NativeSelect
                        aria-label={`Role of ${name}`}
                        className="w-28"
                        disabled={changeRole.isPending}
                        onChange={(e) => confirmRole(m, e.target.value as Role)}
                        size="sm"
                        value={m.role}
                      >
                        {(myRole === 'owner' ? (['member', 'admin', 'owner'] as Role[]) : (['member', 'admin'] as Role[])).map((r) => (
                          <NativeSelectOption key={r} value={r}>
                            {ROLE_INFO[r].label}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    ) : (
                      <Tooltip toggleable>
                        <TooltipTrigger
                          className="cursor-default rounded-sm text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          type="button"
                        >
                          {roleLabel(m.role)}
                        </TooltipTrigger>
                        <TooltipContent>
                          {p.lastOwner
                            ? 'The only owner. Make someone else an owner before changing this role.'
                            : p.self
                              ? 'Ask another owner or admin to change your role.'
                              : (ROLE_INFO[m.role as Role]?.description ?? '')}
                        </TooltipContent>
                      </Tooltip>
                    )}
                    {p.canRemove ? (
                      <DropdownMenu>
                        <DropdownMenuTrigger render={<Button aria-label={`Actions for ${name}`} size="icon-sm" variant="ghost" />}>
                          <MoreHorizontalIcon />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-52">
                          <DropdownMenuItem
                            onClick={async () => {
                              const ok = await confirm({
                                title: `Remove ${name}?`,
                                description:
                                  'They lose access to every project in this workspace immediately. Their past actions stay in the audit trail.',
                                confirmLabel: 'Remove member',
                                destructive: true,
                              });
                              if (ok) remove.mutate(m);
                            }}
                            variant="destructive"
                          >
                            Remove from workspace
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    ) : (
                      <span className="hidden size-(--control-size-compact) sm:block" />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </SettingsSection>

      {pending.length ? (
        <SettingsSection title="Pending invitations">
          <ul className="divide-y" data-testid="pending-invitations">
            {pending.map((i) => (
              <li className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:gap-3" key={i.id}>
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm">{i.email}</span>
                  <span className="text-muted-foreground text-xs">
                    {roleLabel(i.role ?? 'member')}, expires <Timestamp format="relative" iso={new Date(i.expiresAt).toISOString()} />
                  </span>
                </div>
                {canManage ? (
                  <div className="flex items-center gap-1">
                    <CopyButton label="Copy link" showLabel size="sm" value={invitationUrl(i.id)} variant="outline" />
                    <Button
                      disabled={resend.isPending}
                      loading={resend.isPending && resend.variables?.email === i.email}
                      onClick={() => resend.mutate({ email: i.email, role: (i.role ?? 'member') as Role, resend: true })}
                      size="sm"
                      variant="ghost"
                    >
                      Resend email
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger render={<Button aria-label={`Actions for ${i.email}`} size="icon-sm" variant="ghost" />}>
                        <MoreHorizontalIcon />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-48">
                        <DropdownMenuItem
                          onClick={async () => {
                            const ok = await confirm({
                              title: `Cancel the invitation for ${i.email}?`,
                              description: 'The link in their email stops working. You can invite them again later.',
                              confirmLabel: 'Cancel invitation',
                              destructive: true,
                            });
                            if (ok) cancel.mutate(i.id);
                          }}
                          variant="destructive"
                        >
                          Cancel invitation
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </SettingsSection>
      ) : null}

      {/* Any member may leave; the last owner may not, since nobody could manage the workspace after them (#2). */}
      {org.data ? (
        <SettingsSection
          action={
            <Button
              data-testid="leave-workspace"
              disabled={lastOwnerSelf}
              loading={leave.isPending}
              onClick={async () => {
                const workspace = org.data;
                if (!workspace) return;
                const ok = await confirm({
                  title: `Leave ${workspace.name}?`,
                  description: `You lose access to every project in ${workspace.name} at once. To come back, an owner or admin has to invite you again.`,
                  confirmLabel: 'Leave workspace',
                  destructive: true,
                });
                if (ok) leave.mutate({ id: workspace.id, name: workspace.name });
              }}
              size="sm"
              variant="outline"
            >
              Leave workspace
            </Button>
          }
          description={
            lastOwnerSelf ? 'You are the only owner. Make another member an owner first.' : `You lose access to every project in ${org.data.name}.`
          }
          title="Leave workspace"
        />
      ) : null}
    </div>
  );
}

const rank = (role: string) => ({ owner: 0, admin: 1, member: 2 })[role] ?? 3;
