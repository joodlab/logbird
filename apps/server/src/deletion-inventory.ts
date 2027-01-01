import { prisma } from '@logbird/database';

/** Every accepted request matters, including a purge that hadn't finished at the point of failure. */
export async function captureDeletions() {
  const [workspaces, accounts] = await prisma.$transaction(
    [
      prisma.workspaceDeletion.findMany({
        select: { id: true, organizationId: true, requestedById: true, requestedAt: true },
        orderBy: { organizationId: 'asc' },
      }),
      prisma.accountDeletion.findMany({ orderBy: { userId: 'asc' } }),
    ],
    { isolationLevel: 'RepeatableRead' },
  );
  return { workspaces, accounts };
}
