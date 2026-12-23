import { z } from 'zod';

/** Account and workspace deletion. Both are permanent and need a typed confirmation. */

/** `confirm` is the workspace slug, exactly. Sending it again for an unfinished deletion retries it. */
export const requestWorkspaceDeletionSchema = z.object({ confirm: z.string().max(120).optional() }).strict();

export const workspaceDeletionStatusSchema = z.enum(['pending', 'running', 'failed', 'completed']).meta({
  description:
    'pending: waiting to start or to retry by itself. running: in progress. failed: stopped after repeated failures; an owner retries it. completed: every event and the workspace itself are gone.',
});
export const workspaceDeletionSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  status: workspaceDeletionStatusSchema,
  requestedAt: z.string(),
  completedAt: z.string().nullable(),
  projects: z.object({ total: z.number().int().nonnegative(), deleted: z.number().int().nonnegative() }),
  /** Why the last attempt stopped, as a code (e.g. `ingest_pending`); null when it did not. */
  error: z.string().nullable(),
});
export type WorkspaceDeletion = z.infer<typeof workspaceDeletionSchema>;

/**
 * Without `id`: the deletion of the active workspace, for its owners. With `id`: a deletion the caller requested, which
 * still answers after it completed and the workspace is gone.
 */
export const workspaceDeletionQuerySchema = z.object({ id: z.string().max(64).optional() });

/** `details` of 409 `project_held` from a workspace deletion: every project that a safeguard still protects. */
export const heldProjectsSchema = z.object({
  projects: z.array(z.object({ id: z.string(), name: z.string(), safeguards: z.array(z.string()) })),
});

/** How long an emailed account-deletion code stays valid, in seconds. */
export const ACCOUNT_DELETION_CODE_TTL_SECONDS = 600;

/** A workspace whose only owner is the caller: make someone else an owner, or finish deleting it, first. */
export const accountDeletionBlockerSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  /** Set while the workspace itself is being deleted: wait for that to complete. */
  deletionRequestedAt: z.string().nullable(),
});
export const accountDeletionPreviewSchema = z.object({
  email: z.string(),
  /** Workspaces the caller leaves by deleting the account. */
  memberships: z.number().int().nonnegative(),
  blockers: z.array(accountDeletionBlockerSchema),
});
export type AccountDeletionPreview = z.infer<typeof accountDeletionPreviewSchema>;

export const accountDeletionCodeResponseSchema = z.object({ expiresAt: z.string() });

/** `confirm` is the account's email address (case ignored); `code` is the six digits emailed to it. */
export const deleteAccountSchema = z.object({ confirm: z.string().max(320).optional(), code: z.string().max(16).optional() }).strict();
export const deleteAccountResponseSchema = z.object({ success: z.literal(true) });
