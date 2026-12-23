/**
 * @logbird/email — Logbird's transactional email templates.
 *
 * This entry is side-effect free (no env, no SMTP): render any email anywhere — the server, the preview app in
 * `apps/email`, tests. Sending lives in `@logbird/email/send`.
 */
import { accountDeleted } from './templates/account-deleted';
import { invitation } from './templates/invitation';
import { memberJoined } from './templates/member-joined';
import { roleChanged } from './templates/role-changed';
import { signInCode } from './templates/sign-in-code';

export type { EmailFixtures } from './fixtures';
export { createFixtures, fixtures } from './fixtures';
export { clientIp, describeUserAgent, primaryRole } from './format';
export type { EmailDefinition, RenderedEmail } from './render';
export { renderEmail } from './render';
export { AccountDeletedEmail, type AccountDeletedEmailProps, accountDeleted } from './templates/account-deleted';
export { InvitationEmail, type InvitationEmailProps, invitation } from './templates/invitation';
export { MemberJoinedEmail, type MemberJoinedEmailProps, memberJoined } from './templates/member-joined';
export { RoleChangedEmail, type RoleChangedEmailProps, roleChanged } from './templates/role-changed';
export { type OtpPurpose, SignInCodeEmail, type SignInCodeEmailProps, signInCode } from './templates/sign-in-code';

/** Every email Logbird sends, keyed like `fixtures`. Tests, previews and the send command iterate over this. */
export const emails = { signInCode, invitation, memberJoined, roleChanged, accountDeleted } as const;
export type EmailKey = keyof typeof emails;
