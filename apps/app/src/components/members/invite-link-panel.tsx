import { INVITE_LINK_EXPIRY_DAYS, type InviteLink } from '@logbird/contracts';
import { CopyButton } from '@logbird/ui/components/copy-button';
import { ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { useConfirm } from '@logbird/ui/components/ui/confirm';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@logbird/ui/components/ui/dialog';
import { Input } from '@logbird/ui/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@logbird/ui/components/ui/input-group';
import { Label } from '@logbird/ui/components/ui/label';
import { SegmentedControl, SegmentedControlItem } from '@logbird/ui/components/ui/segmented-control';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@logbird/ui/components/ui/tooltip';
import { cn } from '@logbird/ui/lib/utils';
import { useForm } from '@tanstack/react-form';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2Icon, ChevronDownIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { useId, useState } from 'react';
import { HelpTip } from '@/components/settings-section';
import { Optional } from '@/components/text-field';
import { Timestamp } from '@/components/timestamp';
import { errorMessage } from '@/lib/api/errors';
import { signupModeQuery } from '@/lib/api/queries';
import { formatFull } from '@/lib/format';
import { fieldErrorMessage } from '@/lib/forms';
import {
  DOMAIN_RE,
  emailDomain,
  INVITE_LINK_STATE_LABEL,
  type InviteLinkRole,
  normalizeDomain,
  useCreateInviteLink,
  useInviteLinks,
  useRevokeInviteLink,
  usesLabel,
} from '@/lib/invite-links';
import { ROLE_INFO, roleLabel, useOrganization } from '@/lib/organization';
import { inviteLinkAnyEmailHelp, inviteLinkDialogDescription, inviteLinkPanelDescription } from '@/lib/signup-copy';
import { useConsoleZone } from '@/lib/time-zone';

/** Webmail domains are never offered as a one-click "only people from my company" restriction. */
const PUBLIC_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'proton.me']);

/**
 * Shareable join links for the active workspace (Settings → Members, next to the email form). Owners and admins create,
 * copy and revoke them; the list itself is admin-only, so the page leaves this panel out for everyone else.
 */
export function InviteLinkPanel() {
  const { me } = useOrganization();
  const signupMode = useQuery(signupModeQuery(me.data?.user.id ?? null));
  const links = useInviteLinks();
  const [createOpen, setCreateOpen] = useState(false);
  const [showInactive, setShowInactive] = useState(false);
  const active = links.data?.filter((l) => l.state === 'active') ?? [];
  const inactive = links.data?.filter((l) => l.state !== 'active') ?? [];

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="invite-link-panel">
      <div className="flex min-h-(--control-size-compact) items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <h3 className="font-medium text-sm">By link</h3>
          <HelpTip label="invite links">{inviteLinkPanelDescription(signupMode.data?.mode)}</HelpTip>
        </div>
        {active.length > 0 ? (
          <Button onClick={() => setCreateOpen(true)} size="sm" variant="outline">
            <PlusIcon />
            New link
          </Button>
        ) : null}
      </div>

      {links.isPending ? (
        <Skeleton className="h-(--control-size-default) w-full" />
      ) : links.isError ? (
        <ErrorState error={links.error} onRetry={() => links.refetch()} size="sm" title="Could not load invite links" />
      ) : active.length === 0 ? (
        <Button className="self-start" data-testid="invite-link-empty" onClick={() => setCreateOpen(true)} variant="outline">
          <PlusIcon />
          Create invite link
        </Button>
      ) : (
        <ul className="divide-y" data-testid="invite-links">
          {active.map((link) => (
            <InviteLinkRow key={link.id} link={link} />
          ))}
        </ul>
      )}

      {inactive.length > 0 ? (
        <div className="flex flex-col gap-2">
          <button
            aria-expanded={showInactive}
            className="inline-flex items-center gap-1 self-start text-muted-foreground text-xs outline-none hover:text-foreground focus-visible:underline"
            onClick={() => setShowInactive((v) => !v)}
            type="button"
          >
            <ChevronDownIcon className={cn('size-3.5 transition-transform', showInactive && 'rotate-180')} />
            {showInactive ? 'Hide' : 'Show'} inactive links
          </button>
          {showInactive ? (
            <ul className="divide-y" data-testid="invite-links-inactive">
              {inactive.map((link) => (
                <InviteLinkRow key={link.id} link={link} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <CreateInviteLinkDialog onOpenChange={setCreateOpen} open={createOpen} />
    </div>
  );
}

function InviteLinkRow({ link }: { link: InviteLink }) {
  useConsoleZone(); // Range labels and times read the console zone: re-render when the reader switches it.
  const confirm = useConfirm();
  const revoke = useRevokeInviteLink();
  const isActive = link.state === 'active';
  const display = link.url.replace(/^https?:\/\//, '');
  return (
    <li className="flex flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0" data-state={link.state} data-testid="invite-link-row">
      <div className="flex min-w-0 items-center gap-2">
        <code
          className={cn(
            'min-w-0 flex-1 truncate font-mono text-[12.5px]',
            !isActive && 'text-muted-foreground line-through decoration-muted-foreground/40',
          )}
          title={link.url}
        >
          {display}
        </code>
        {isActive ? (
          <>
            <CopyButton label="Copy link" showLabel size="sm" value={link.url} variant="outline" />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    aria-label="Revoke invite link"
                    className="text-muted-foreground hover:text-destructive"
                    disabled={revoke.isPending}
                    loading={revoke.isPending && revoke.variables?.id === link.id}
                    onClick={async () => {
                      const ok = await confirm({
                        title: 'Revoke this invite link?',
                        description:
                          `It stops working immediately for anyone who has not joined yet. ${link.uses ? `The ${link.uses} ${link.uses === 1 ? 'person' : 'people'} who already joined stay${link.uses === 1 ? 's' : ''} in the workspace.` : ''}`.trim(),
                        confirmLabel: 'Revoke link',
                        destructive: true,
                      });
                      if (ok) revoke.mutate(link);
                    }}
                    size="icon-sm"
                    variant="ghost"
                  />
                }
              >
                <Trash2Icon />
              </TooltipTrigger>
              <TooltipContent>Revoke link</TooltipContent>
            </Tooltip>
          </>
        ) : (
          <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{INVITE_LINK_STATE_LABEL[link.state]}</span>
        )}
      </div>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-muted-foreground text-xs">
        <span className="text-foreground">{roleLabel(link.role)}</span>
        <span className="tabular-nums">{usesLabel(link)}</span>
        {link.state === 'revoked' && link.revokedAt ? (
          <span>
            Revoked <Timestamp format="relative" iso={link.revokedAt} />
          </span>
        ) : (
          <span title={formatFull(link.expiresAt)}>
            {link.state === 'expired' ? 'Expired' : 'Expires'} <Timestamp format="relative" iso={link.expiresAt} />
          </span>
        )}
        {link.allowedDomain ? (
          <span>
            Only <span className="font-mono text-foreground">@{link.allowedDomain}</span>
          </span>
        ) : null}
      </p>
    </li>
  );
}

const EXPIRY_LABEL: Record<number, string> = { 1: '1 day', 7: '7 days', 30: '30 days' };

function CreateInviteLinkDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  useConsoleZone(); // Range labels and times read the console zone: re-render when the reader switches it.
  const id = useId();
  const { me } = useOrganization();
  const create = useCreateInviteLink();
  const signupMode = useQuery(signupModeQuery(me.data?.user.id ?? null));
  const [created, setCreated] = useState<InviteLink | null>(null);
  const myDomain = emailDomain(me.data?.user.email ?? '');
  const suggestDomain = myDomain && !PUBLIC_DOMAINS.has(myDomain) ? myDomain : null;

  const form = useForm({
    defaultValues: { role: 'member' as InviteLinkRole, expiresInDays: 7, maxUses: '', allowedDomain: '' },
    onSubmit: async ({ value }) => {
      const domain = normalizeDomain(value.allowedDomain);
      try {
        const link = await create.mutateAsync({
          role: value.role,
          expiresInDays: value.expiresInDays,
          maxUses: value.maxUses.trim() ? Number(value.maxUses) : null,
          allowedDomain: domain || null,
        });
        setCreated(link);
      } catch {
        // Shown inline.
      }
    },
  });

  const close = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      setTimeout(() => {
        setCreated(null);
        form.reset();
        create.reset();
      }, 200);
    }
  };

  return (
    <Dialog onOpenChange={close} open={open}>
      <DialogContent className="sm:max-w-md" data-testid="create-invite-link-dialog">
        {created ? (
          <div className="flex min-w-0 flex-col gap-4">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <CheckCircle2Icon className="size-5 text-outcome-success" />
                Invite link ready
              </DialogTitle>
            </DialogHeader>
            <div className="flex min-w-0 items-center gap-2 rounded-lg border bg-muted/40 py-1.5 ps-3 pe-1.5">
              <code className="min-w-0 flex-1 truncate font-mono text-[13px]" data-testid="created-invite-link">
                {created.url}
              </code>
              <CopyButton label="Copy link" showLabel size="sm" value={created.url} variant="outline" />
            </div>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted-foreground">Role</dt>
              <dd>{roleLabel(created.role)}</dd>
              {created.allowedDomain ? (
                <>
                  <dt className="text-muted-foreground">Email domain</dt>
                  <dd className="font-mono">@{created.allowedDomain}</dd>
                </>
              ) : null}
              {created.maxUses ? (
                <>
                  <dt className="text-muted-foreground">Max uses</dt>
                  <dd>{created.maxUses}</dd>
                </>
              ) : null}
              <dt className="text-muted-foreground">Expires</dt>
              <dd>{formatFull(created.expiresAt)}</dd>
            </dl>
            <DialogFooter>
              <Button onClick={() => close(false)}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <form
            className="flex min-w-0 flex-col gap-5"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              form.handleSubmit();
            }}
          >
            <DialogHeader>
              <DialogTitle>Create invite link</DialogTitle>
              <DialogDescription>{inviteLinkDialogDescription(signupMode.data?.mode)}</DialogDescription>
            </DialogHeader>

            <form.Field name="role">
              {(field) => (
                <div className="flex flex-col gap-1.5">
                  <Label id={`${id}-role`}>Role</Label>
                  <SegmentedControl aria-labelledby={`${id}-role`} className="flex-nowrap" role="group">
                    {(['member', 'admin'] as const).map((role) => (
                      <SegmentedControlItem active={field.state.value === role} key={role} onClick={() => field.handleChange(role)}>
                        {ROLE_INFO[role].label}
                      </SegmentedControlItem>
                    ))}
                  </SegmentedControl>
                  <p className="text-muted-foreground text-xs">{ROLE_INFO[field.state.value].description}</p>
                </div>
              )}
            </form.Field>

            <form.Field name="expiresInDays">
              {(field) => (
                <div className="flex flex-col gap-1.5">
                  <Label id={`${id}-expiry`}>Expires after</Label>
                  <SegmentedControl aria-labelledby={`${id}-expiry`} className="flex-nowrap" role="group">
                    {INVITE_LINK_EXPIRY_DAYS.map((days) => (
                      <SegmentedControlItem active={field.state.value === days} key={days} onClick={() => field.handleChange(days)}>
                        {EXPIRY_LABEL[days]}
                      </SegmentedControlItem>
                    ))}
                  </SegmentedControl>
                </div>
              )}
            </form.Field>

            <div className="grid gap-5 sm:grid-cols-2">
              <form.Field
                name="maxUses"
                validators={{
                  onSubmit: ({ value }) => {
                    if (!value.trim()) return;
                    const n = Number(value);
                    if (!Number.isInteger(n) || n < 1 || n > 1000) return 'Use a whole number from 1 to 1000.';
                  },
                }}
              >
                {(field) => {
                  const message = fieldErrorMessage(field.state.meta.errors);
                  return (
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${id}-uses`}>
                        Max uses <Optional />
                      </Label>
                      <Input
                        aria-invalid={Boolean(message) || undefined}
                        id={`${id}-uses`}
                        inputMode="numeric"
                        max={1000}
                        min={1}
                        onChange={(e) => field.handleChange(e.target.value)}
                        placeholder="Unlimited"
                        type="number"
                        value={field.state.value}
                      />
                      {message ? <p className="text-destructive text-xs">{message}</p> : null}
                    </div>
                  );
                }}
              </form.Field>

              <form.Field
                name="allowedDomain"
                validators={{
                  onSubmit: ({ value }) => {
                    const domain = normalizeDomain(value);
                    if (domain && !DOMAIN_RE.test(domain)) return 'Enter a domain like acme.com.';
                  },
                }}
              >
                {(field) => {
                  const message = fieldErrorMessage(field.state.meta.errors);
                  return (
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${id}-domain`}>
                        Email domain <Optional />
                      </Label>
                      <InputGroup>
                        <InputGroupAddon>@</InputGroupAddon>
                        <InputGroupInput
                          aria-invalid={Boolean(message) || undefined}
                          autoCapitalize="none"
                          autoComplete="off"
                          id={`${id}-domain`}
                          onChange={(e) => field.handleChange(e.target.value)}
                          placeholder={suggestDomain ?? 'acme.com'}
                          spellCheck={false}
                          value={field.state.value}
                        />
                      </InputGroup>
                      {message ? (
                        <p className="text-destructive text-xs">{message}</p>
                      ) : suggestDomain && !field.state.value ? (
                        <button
                          className="self-start text-brand text-xs hover:underline"
                          onClick={() => field.handleChange(suggestDomain)}
                          type="button"
                        >
                          Only @{suggestDomain}
                        </button>
                      ) : (
                        <p className="text-muted-foreground text-xs">
                          {field.state.value ? 'Other addresses cannot join.' : inviteLinkAnyEmailHelp(signupMode.data?.mode)}
                        </p>
                      )}
                    </div>
                  );
                }}
              </form.Field>
            </div>

            {create.isError ? (
              <p className="text-destructive text-sm" role="alert">
                {errorMessage(create.error)}
              </p>
            ) : null}
            <DialogFooter>
              <Button onClick={() => close(false)} type="button" variant="outline">
                Cancel
              </Button>
              <form.Subscribe selector={(s) => s.isSubmitting}>
                {(submitting) => (
                  <Button data-testid="create-invite-link-submit" loading={submitting} type="submit">
                    Create link
                  </Button>
                )}
              </form.Subscribe>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
