import { AsyncLocalStorage } from 'node:async_hooks';
import { queueAfterTransactionHook, runWithTransaction } from '@better-auth/core/context';
import { SIGN_IN_CODE_TTL_SECONDS } from '@logbird/contracts';
import { isWorkspaceDeletingError, isWorkspaceNeedsOwnerError, Prisma, prisma, WORKSPACE_DELETING, WORKSPACE_NEEDS_OWNER } from '@logbird/database';
import { clientIp, primaryRole } from '@logbird/email';
import { sendMemberJoined, sendOrganizationInvitation, sendRoleChanged, sendSignInCode } from '@logbird/email/send';
import { createEnv } from '@t3-oss/env-core';
import { type BetterAuthOptions, betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { APIError, createAuthEndpoint, createAuthMiddleware, originCheckMiddleware } from 'better-auth/api';
import { deleteSessionCookie } from 'better-auth/cookies';
import { organization as betterAuthOrganization, emailOTP, type OrganizationOptions } from 'better-auth/plugins';
import { z } from 'zod';
import { recordSessionSignIn } from './sign-in-audit';
import { emailDomain, mayCreateAccount, mayCreateWorkspace } from './signup-policy';

type AuditUser = { id: string; name: string; email: string };
type AuthAudit = {
  organizationId: string;
  action: string;
  actor: AuditUser;
  target: { type: string; id: string; name?: string };
  changes?: unknown[];
  description?: string;
  context?: { requestId: string; ip: string; userAgent: string };
};
export const authAuditContext = new AsyncLocalStorage<{
  actor?: AuditUser;
  requestId: string;
  ip: string;
  userAgent: string;
  path?: string;
}>();
let auditHandler: ((event: AuthAudit) => Promise<unknown>) | undefined;
export const setAuthAuditHandler = (handler: NonNullable<typeof auditHandler>) => {
  auditHandler = handler;
};
function record(
  organizationId: string,
  action: string,
  fallback: AuditUser,
  target: { type: string; id: string; name?: string },
  changes?: unknown[],
  description?: string,
) {
  const context = authAuditContext.getStore();
  return auditHandler?.({
    organizationId,
    action,
    actor: action === 'auth.signed_in' ? fallback : (context?.actor ?? fallback),
    target,
    changes,
    description,
    context,
  }).catch(() => console.error(JSON.stringify({ event: 'auth.audit_storage_unavailable', action })));
}
const env = createEnv({
  server: { APP_URL: z.url(), TRUSTED_ORIGINS: z.string().default(''), BETTER_AUTH_SECRET: z.string().min(32) },
  runtimeEnv: process.env,
});
if (
  process.env.NODE_ENV === 'production' &&
  new URL(env.APP_URL).protocol !== 'https:' &&
  !['localhost', '127.0.0.1'].includes(new URL(env.APP_URL).hostname)
)
  throw new Error('APP_URL must use HTTPS in production');
/**
 * Signup policy (AUTH_SIGNUP). A refused address is treated exactly like a wrong code: the send step answers
 * 200 without delivering anything and sign-in fails with better-auth's own INVALID_OTP, so responses never
 * reveal whether an address has an account. Refusals log the domain only.
 */
async function signupAllowed(email: string, path: string) {
  if (await mayCreateAccount(email)) return true;
  console.warn(JSON.stringify({ level: 'warn', event: 'auth.signup_refused', domain: emailDomain(email), path }));
  return false;
}
const invalidCode = () => new APIError('BAD_REQUEST', { message: 'Invalid OTP', code: 'INVALID_OTP' });
/** The person deleted their account after this request read their session. */
const accountIsGone = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && /member_userId_fkey/.test(error.message);
async function explainRefusal<T>(write: Promise<T>) {
  try {
    return await write;
  } catch (error) {
    if (accountIsGone(error)) throw new APIError('UNAUTHORIZED', { message: 'Sign in to continue.', code: 'UNAUTHORIZED' });
    const refusal = isWorkspaceNeedsOwnerError(error) ? WORKSPACE_NEEDS_OWNER : isWorkspaceDeletingError(error) ? WORKSPACE_DELETING : undefined;
    if (refusal) throw new APIError('CONFLICT', { message: refusal.message, code: refusal.code.toUpperCase() });
    throw error;
  }
}
/**
 * The client better-auth writes through: a trigger's refusal (the last owner leaving, or joining a workspace that is
 * being deleted) becomes a 409 sentence.
 */
const guardedPrisma = prisma.$extends({
  query: {
    member: { $allOperations: ({ args, query }) => explainRefusal(query(args)) },
    invitation: { $allOperations: ({ args, query }) => explainRefusal(query(args)) },
  },
});
const adapterFor = (transaction: boolean) => prismaAdapter(guardedPrisma as unknown as typeof prisma, { provider: 'postgresql', transaction });
let atomicAdapter: ReturnType<ReturnType<typeof adapterFor>> | undefined;
/**
 * better-auth writes a new workspace and then its owner as two commits. An account deleted in between, or a lost
 * connection, left a workspace nobody could open and whose name stayed taken. In one transaction, the owner's row either
 * makes the account deletion wait and then see the workspace, or fails and takes the workspace with it.
 */
const organization = ((options: OrganizationOptions) => {
  const plugin = betterAuthOrganization(options);
  const create = plugin.endpoints.createOrganization;
  const atomic = (ctx: { context: { options: BetterAuthOptions } }) => {
    atomicAdapter ??= adapterFor(true)(ctx.context.options);
    return runWithTransaction(atomicAdapter, () => create(ctx as never));
  };
  plugin.endpoints.createOrganization = Object.assign(atomic, create);
  return plugin;
}) as typeof betterAuthOrganization;
const displayName = (user: { name?: string | null; email: string }) => user.name?.trim() || user.email;
/** Courtesy notifications must never fail the action that triggered them. */
async function notify(kind: string, send: () => Promise<unknown>) {
  try {
    await send();
  } catch (error) {
    console.error(JSON.stringify({ level: 'error', event: 'email.failed', kind, message: error instanceof Error ? error.message : String(error) }));
  }
}
export const auth = betterAuth({
  baseURL: env.APP_URL,
  // Session ends belong to Logbird's atomic deletion/outbox routes. Keep the library router closed too.
  disabledPaths: ['/sign-out', '/revoke-session', '/revoke-sessions', '/revoke-other-sessions'],
  // The API boundary enforces shared Redis limits across replicas.
  rateLimit: { enabled: false },
  secret: env.BETTER_AUTH_SECRET,
  trustedOrigins: [env.APP_URL, ...env.TRUSTED_ORIGINS.split(',').filter(Boolean)],
  // Member writes that would leave a workspace without an owner are refused by a database trigger; better-auth would
  // answer that with a bare 500, so it becomes a 409 with a sentence here, at the one place its writes go through.
  database: adapterFor(false),
  advanced: {
    // Keep cookie request validation enabled in tests as well as production.
    disableOriginCheck: false,
    disableCSRFCheck: false,
    cookiePrefix: 'logbird',
    useSecureCookies: new URL(env.APP_URL).protocol === 'https:',
    defaultCookieAttributes: { httpOnly: true, sameSite: 'lax' },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== '/sign-in/email-otp') return;
      const email = (ctx.body as { email?: unknown } | undefined)?.email;
      if (typeof email === 'string' && !(await signupAllowed(email, ctx.path))) throw invalidCode();
    }),
  },
  databaseHooks: {
    user: {
      create: {
        // Backstop for any other path that creates a user.
        before: async (user) => {
          if (!(await signupAllowed(user.email, 'user.create'))) throw invalidCode();
        },
      },
    },
    session: {
      create: {
        after: async (session) => {
          try {
            await recordSessionSignIn(session, env.BETTER_AUTH_SECRET, authAuditContext.getStore());
          } catch {
            console.error(JSON.stringify({ event: 'auth.audit_storage_unavailable', action: 'auth.signed_in' }));
          }
        },
      },
    },
  },
  plugins: [
    emailOTP({
      otpLength: 6,
      storeOTP: 'hashed',
      expiresIn: SIGN_IN_CODE_TTL_SECONDS,
      disableSignUp: false,
      async sendVerificationOTP({ email, otp, type }, ctx) {
        // Restricted signup: answer like any other request but never deliver a code to a refused address.
        if (type === 'sign-in' && !(await signupAllowed(email, '/email-otp/send-verification-otp'))) return;
        // Device / IP hints help the recipient spot a request that was not theirs.
        const request = authAuditContext.getStore();
        await sendSignInCode({
          email,
          code: otp,
          purpose: type,
          expiresInMinutes: SIGN_IN_CODE_TTL_SECONDS / 60,
          requestedAt: new Date(),
          userAgent: request?.userAgent || ctx?.headers?.get('user-agent') || undefined,
          // Already resolved by the server from the trusted proxy hop or the socket peer; never a raw header.
          ip: clientIp(request?.ip),
        });
      },
    }),
    organization({
      // Deleting a workspace here would cascade its projects in Postgres but leave their events in ClickHouse, where
      // nothing points at them and retention never reaches them. Workspaces are deleted through /api/workspace/deletion,
      // which purges every project first. Never enable this.
      disableOrganizationDeletion: true,
      // Under AUTH_SIGNUP=restricted only approved domains may start workspaces, so admitted outsiders cannot invite strangers.
      allowUserToCreateOrganization: (user) => mayCreateWorkspace(user.email),
      organizationHooks: {
        afterCreateOrganization: async ({ organization, user }) => {
          // The workspace is not committed yet, and may still not be.
          await queueAfterTransactionHook(async () => {
            await record(organization.id, 'organization.created', user, { type: 'organization', id: organization.id, name: organization.name });
          });
        },
        beforeUpdateOrganization: async ({ organization: input }) => {
          if (input.name !== undefined || input.slug !== undefined)
            throw new APIError('FORBIDDEN', { message: 'Use PATCH /api/workspace to change the workspace name or URL slug.' });
        },
        afterCreateInvitation: async ({ organization, inviter, invitation }) => {
          await record(organization.id, 'member.invited', inviter, { type: 'invitation', id: invitation.id, name: invitation.email });
        },
        afterUpdateMemberRole: async ({ organization, user, member, previousRole }) => {
          await record(organization.id, 'member.role.changed', user, { type: 'user', id: member.userId, name: user.email }, [
            { field: 'role', before: previousRole, after: member.role },
          ]);
          // `user` is the member whose role changed; the person who changed it is the session user.
          const changedBy = authAuditContext.getStore()?.actor;
          if (!changedBy || changedBy.id === member.userId || previousRole === member.role) return;
          await notify('role-changed', () =>
            sendRoleChanged({
              email: user.email,
              workspace: organization.name,
              previousRole: primaryRole(previousRole),
              role: primaryRole(member.role),
              changedByName: displayName(changedBy),
              changedByEmail: changedBy.email,
              changedAt: new Date(),
            }),
          );
        },
        afterRejectInvitation: async ({ organization, invitation, user }) => {
          await record(organization.id, 'member.invitation.rejected', user, { type: 'invitation', id: invitation.id, name: invitation.email });
        },
        afterCancelInvitation: async ({ organization, invitation, cancelledBy }) => {
          await record(organization.id, 'member.invitation.canceled', cancelledBy, { type: 'invitation', id: invitation.id, name: invitation.email });
        },
        afterAcceptInvitation: async ({ organization, invitation, member, user }) => {
          await record(organization.id, 'member.invitation.accepted', user, { type: 'invitation', id: invitation.id, name: invitation.email });
          if (!invitation.inviterId || invitation.inviterId === user.id) return;
          await notify('member-joined', async () => {
            const inviter = await prisma.user.findUnique({ where: { id: invitation.inviterId }, select: { email: true } });
            if (!inviter) return;
            await sendMemberJoined({
              inviterEmail: inviter.email,
              workspace: organization.name,
              workspaceId: organization.id,
              memberName: displayName(user),
              memberEmail: user.email,
              role: primaryRole(member.role),
              joinedAt: new Date(),
            });
          });
        },
        afterRemoveMember: async ({ organization, user, member }) => {
          await record(organization.id, 'member.removed', user, { type: 'user', id: member.userId, name: user.email });
        },
      },
      async sendInvitationEmail(data) {
        const inviter = data.inviter.user;
        await sendOrganizationInvitation({
          email: data.email,
          workspace: data.organization.name,
          inviterName: displayName(inviter),
          inviterEmail: inviter.email,
          role: primaryRole(data.role),
          url: `${env.APP_URL}/accept-invitation/${data.id}`,
          expiresAt: new Date(data.invitation.expiresAt),
          sentAt: new Date(),
        });
      },
    }),
  ],
});
export type AuthSession = typeof auth.$Infer.Session;

// Called locally only; this endpoint is not registered on better-auth's HTTP router.
const expireSessionCookies = createAuthEndpoint('/internal-cookie-expiry', { method: 'POST' }, async (ctx) => {
  deleteSessionCookie(ctx);
  return ctx.json({ success: true });
});
export async function clearSessionCookies(headers: Headers) {
  const response = await expireSessionCookies({ headers, context: await auth.$context, asResponse: true });
  return response.headers.getSetCookie();
}

const validateCookieOrigin = createAuthEndpoint('/internal-origin-check', { method: 'POST', use: [originCheckMiddleware] }, async (ctx) =>
  ctx.json({ success: true }),
);
/** The same Origin/Referer matcher and cookie CSRF check as better-auth's HTTP router. */
export async function trustedSessionMutation(request: Request) {
  const source = request.headers.get('origin') || request.headers.get('referer');
  if (!source || source === 'null' || request.headers.get('sec-fetch-site') === 'cross-site') return false;
  const headers = new Headers(request.headers);
  // These routes authenticate only with cookies; force the library's cookie branch even for an anonymous request.
  if (!headers.has('cookie')) headers.set('cookie', '');
  try {
    const response = await validateCookieOrigin({
      request: new Request(request.url, { method: 'POST', headers }),
      headers,
      context: await auth.$context,
      asResponse: true,
    });
    return response.ok;
  } catch (error) {
    if (error instanceof APIError && error.status === 'FORBIDDEN') return false;
    throw error;
  }
}
