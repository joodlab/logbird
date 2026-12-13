import { z } from 'zod';

/** A non-secret session id, scoped to the signed-in user by the server. */
export const revokeSessionSchema = z.object({ sessionId: z.string().min(1).max(256) }).strict();
export const sessionActionResponseSchema = z.object({ success: z.literal(true), revoked: z.number().int().nonnegative() });

/**
 * How long an emailed sign-in code stays valid, in seconds. The single source for the auth server's emailOTP
 * `expiresIn`, the sign-in email copy and the console's verify page.
 */
export const SIGN_IN_CODE_TTL_SECONDS = 600;

/** "10 minutes" for copy that states the sign-in code lifetime. */
export function signInCodeLifetimeLabel(seconds = SIGN_IN_CODE_TTL_SECONDS): string {
  const minutes = Math.round(seconds / 60);
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

/**
 * How this instance admits new accounts (`AUTH_SIGNUP`): `open` lets the sign-in step create any account; under
 * `restricted`, a new account needs an approved email domain, a pending email invitation, or an active invite link
 * limited to its domain. Existing accounts can always sign in.
 */
export const signupModeSchema = z.enum(['open', 'restricted']);
export type SignupMode = z.infer<typeof signupModeSchema>;

/**
 * `GET /api/signup-mode` (no session needed): the mode only, so the console can describe sign-up truthfully. It never
 * names the approved domains. `canCreateWorkspace` is for the signed-in caller's own email (null when signed out).
 */
export const signupModeResponseSchema = z.object({ mode: signupModeSchema, canCreateWorkspace: z.boolean().nullable() });
export type SignupModeResponse = z.infer<typeof signupModeResponseSchema>;
