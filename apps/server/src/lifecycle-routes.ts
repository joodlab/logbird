import { clearSessionCookies } from '@logbird/auth';
import { checkAccountDeletionCode, issueAccountDeletionCode, notifyAccountDeleted } from '@logbird/auth/account-deletion';
import {
  accountDeletionCodeResponseSchema,
  accountDeletionPreviewSchema,
  deleteAccountResponseSchema,
  deleteAccountSchema,
  requestWorkspaceDeletionSchema,
  workspaceDeletionQuerySchema,
  workspaceDeletionSchema,
} from '@logbird/contracts';
import { prisma } from '@logbird/database';
import { Hono } from 'hono';
import { validator } from 'hono-openapi';
import type { ZodType } from 'zod';
import { deleteAccount, previewAccountDeletion } from './account-deletion';
import { ApiError } from './errors';
import { requireSession } from './middlewares';
import { owners, requireRole } from './middlewares/require-role';
import { doc } from './openapi';
import { clientAddress } from './rate-limit';
import type { AppEnv } from './types';
import { requestWorkspaceDeletion, serializeWorkspaceDeletion } from './workspace-deletion';

const body = <T extends ZodType>(schema: T) =>
  validator('json', schema, (result) => {
    if (!result.success) throw new ApiError(422, 'validation_error', 'Invalid request body.', result.error);
  });

/** Account and workspace deletion. These work while the workspace is closed for deletion; every other route does not. */
export const lifecycleRoutes = new Hono<AppEnv>()
  .use('*', requireSession)
  .get(
    '/workspace/deletion',
    doc('Workspace deletion status', workspaceDeletionSchema),
    validator('query', workspaceDeletionQuerySchema),
    async (c) => {
      const { id } = c.req.valid('query');
      const row = id
        ? await prisma.workspaceDeletion.findFirst({ where: { id, requestedById: c.get('user').id } })
        : await prisma.workspaceDeletion.findUnique({ where: { organizationId: (await requireRole(c, owners)).organizationId } });
      if (!row) throw new ApiError(404, 'not_found', 'No workspace deletion was requested.');
      return c.json(serializeWorkspaceDeletion(row));
    },
  )
  .post(
    '/workspace/deletion',
    doc('Delete workspace, or retry an unfinished deletion', workspaceDeletionSchema, 202),
    body(requestWorkspaceDeletionSchema),
    async (c) => {
      const { organizationId } = await requireRole(c, owners);
      const row = await requestWorkspaceDeletion({ organizationId, userId: c.get('user').id, confirm: c.req.valid('json').confirm });
      return c.json(serializeWorkspaceDeletion(row), 202);
    },
  )
  .get('/account/deletion', doc('What deleting your account would do', accountDeletionPreviewSchema), async (c) =>
    c.json(await previewAccountDeletion(c.get('user'))),
  )
  .post('/account/deletion/code', doc('Email an account deletion code', accountDeletionCodeResponseSchema), async (c) => {
    const user = c.get('user');
    const issued = await issueAccountDeletionCode(user, { ip: clientAddress(c), userAgent: c.req.header('user-agent') }).catch(() => {
      throw new ApiError(503, 'email_unavailable', 'The confirmation code could not be sent. Retry shortly.', undefined, 5);
    });
    if (!issued.sent)
      throw new ApiError(429, 'code_recently_sent', 'A code was just sent. Wait a minute before asking again.', undefined, issued.retryAfterSeconds);
    return c.json({ expiresAt: issued.expiresAt.toISOString() });
  })
  .post('/account/deletion', doc('Delete your account', deleteAccountResponseSchema), body(deleteAccountSchema), async (c) => {
    const user = c.get('user');
    const { confirm, code } = c.req.valid('json');
    if (confirm?.trim().toLowerCase() !== user.email.toLowerCase())
      throw new ApiError(422, 'confirmation_required', 'Type your email address to delete your account.');
    if (!code || !(await checkAccountDeletionCode(user, code.trim())))
      throw new ApiError(422, 'invalid_code', 'This code is wrong or has expired. Ask for a new one.');
    // Prepared before the commit, like sign-out: afterwards there is no session left to describe.
    const cookies = await clearSessionCookies(c.req.raw.headers);
    const { email, deletedAt } = await deleteAccount(c);
    await notifyAccountDeleted(email, deletedAt);
    for (const cookie of cookies) c.header('Set-Cookie', cookie, { append: true });
    return c.json({ success: true as const });
  });
