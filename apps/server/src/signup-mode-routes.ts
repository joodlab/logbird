import { auth } from '@logbird/auth';
import { mayCreateWorkspace, type SignupPolicy, signupPolicy } from '@logbird/auth/signup-policy';
import { type SignupModeResponse, signupModeResponseSchema } from '@logbird/contracts';
import { Hono } from 'hono';
import { doc } from './openapi';
import type { AppEnv } from './types';

/** The answer for a caller: the mode, and whether the caller's own email may create a workspace. Never the domains. */
export function signupModeFor(email: string | null, policy: SignupPolicy = signupPolicy): SignupModeResponse {
  return signupModeResponseSchema.parse({ mode: policy.mode, canCreateWorkspace: email === null ? null : mayCreateWorkspace(email, policy) });
}

/**
 * Public (no session needed): the console reads the sign-up mode to describe sign-up truthfully on the login, join and
 * invite-link screens. Mounted before the session-guarded routers so their `*` middleware never runs for it.
 */
export const signupModeRoutes = new Hono<AppEnv>().get('/signup-mode', doc('Sign-up mode', signupModeResponseSchema, 200, 'none'), async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const session = await auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null);
  return c.json(signupModeFor(session?.user.email ?? null));
});
