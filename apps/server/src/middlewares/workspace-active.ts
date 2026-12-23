import { prisma, WORKSPACE_DELETING } from '@logbird/database';
import { ApiError } from '../errors';

export const workspaceDeleting = () => new ApiError(409, WORKSPACE_DELETING.code, WORKSPACE_DELETING.message);

/** A workspace closed for deletion answers nothing: its projects go one by one, so any answer would be a partial one. */
export async function requireActiveWorkspace(organizationId: string) {
  const workspace = await prisma.organization.findUnique({ where: { id: organizationId }, select: { deletionRequestedAt: true } });
  if (workspace?.deletionRequestedAt) throw workspaceDeleting();
}
