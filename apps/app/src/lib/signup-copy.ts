import type { SignupMode } from '@logbird/contracts';

/**
 * Sign-up wording for the login, join and invite-link screens (#355). Under `restricted`, the sign-in step creates an
 * account only for an approved work email, a pending email invitation or a link limited to the address's domain; the
 * approved domains are never shown. `undefined` (mode still loading or unavailable) never promises account creation.
 */
export function loginIntro(mode: SignupMode | undefined): string {
  if (mode === 'open') return 'We’ll email you a 6-digit code to sign in or create an account.';
  if (mode === 'restricted') return 'We’ll email you a 6-digit code to sign in. New accounts need an approved work email or an invitation.';
  return 'We’ll email you a 6-digit code to sign in.';
}

/** The join card's "Who can join" value for a link without an email domain. */
export function joinWhoCanJoin(mode: SignupMode | undefined): string {
  return mode === 'restricted' ? 'Existing accounts and approved work emails' : 'Anyone with this link';
}

/** The note under the join page's email form (signed out). */
export function joinSignInNote(mode: SignupMode | undefined, allowedDomain: string | null): string {
  if (mode === 'open' || (mode === 'restricted' && allowedDomain))
    return 'We email you a 6-digit code. New to Logbird? The same code creates your account, then you come back here to join.';
  if (mode === 'restricted')
    return 'We email you a 6-digit code. New to Logbird? This link only works for existing accounts and approved work emails: otherwise ask for an email invitation.';
  return 'We email you a 6-digit code, then you come back here to join.';
}

/** Members → Invite link description. */
export function inviteLinkPanelDescription(mode: SignupMode | undefined): string {
  if (mode === 'restricted')
    return 'People with the link can join until it expires, runs out of uses or is revoked. New accounts outside the approved email domains need an email invitation or a link limited to their domain.';
  return 'Anyone with the link can join until it expires, runs out of uses or is revoked.';
}

/** The create-link dialog's description. */
export function inviteLinkDialogDescription(mode: SignupMode | undefined): string {
  if (mode === 'restricted')
    return 'People who open it join this workspace with the role you choose. Without an email domain, only existing accounts and approved work emails can join: invite anyone else by email.';
  return 'Anyone who opens it can join this workspace with the role you choose.';
}

/** Help under the dialog's email-domain field when it is empty. */
export function inviteLinkAnyEmailHelp(mode: SignupMode | undefined): string {
  return mode === 'restricted' ? 'Existing accounts and approved work emails can join.' : 'Any email can join.';
}
