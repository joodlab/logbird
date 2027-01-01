import { accountVerificationIdentifiers } from '@logbird/auth/account-deletion';
import { accountDeletionPreviewSchema } from '@logbird/contracts';
import { hasWorkspaceRole, lockOrganizationOwners, type Prisma, prisma } from '@logbird/database';
import type { Context } from 'hono';
import { ApiError } from './errors';
import type { AppEnv } from './types';

const memberships = (db: Prisma.TransactionClient, userId: string) =>
  db.member.findMany({
    where: { userId },
    select: { role: true, organization: { select: { id: true, name: true, slug: true, deletionRequestedAt: true } } },
    orderBy: { organizationId: 'asc' },
  });
type Membership = Awaited<ReturnType<typeof memberships>>[number];
const owned = (rows: Membership[]) => rows.filter((row) => hasWorkspaceRole(row.role, ['owner'])).map((row) => row.organization);

/** Workspaces that would be left without an owner. */
async function lastOwnerOf(db: Prisma.TransactionClient, userId: string, workspaces: Membership['organization'][]) {
  const others = await db.member.findMany({
    where: { organizationId: { in: workspaces.map((w) => w.id) }, userId: { not: userId } },
    select: { organizationId: true, role: true },
  });
  const covered = new Set(others.filter((m) => hasWorkspaceRole(m.role, ['owner'])).map((m) => m.organizationId));
  return workspaces
    .filter((w) => !covered.has(w.id))
    .map((w) => ({ id: w.id, name: w.name, slug: w.slug, deletionRequestedAt: w.deletionRequestedAt?.toISOString() ?? null }));
}

export async function previewAccountDeletion(user: { id: string; email: string }) {
  const rows = await memberships(prisma, user.id);
  return accountDeletionPreviewSchema.parse({
    email: user.email,
    memberships: rows.length,
    blockers: await lastOwnerOf(prisma, user.id, owned(rows)),
  });
}

/**
 * Deletes the signed-in account in one transaction: profile, sessions, sign-in records and memberships. The caller has
 * already checked the emailed code. Refused while the person is the only owner of a workspace.
 *
 * What names the person in a workspace's history stays: its events, safeguards and evidence decisions keep the recorded
 * id and name. What they created and others still use (keys, views, invite links, webhooks) stays without a creator.
 */
export function deleteAccount(c: Context<AppEnv>) {
  return removeAccount(c.get('user').id, { context: c });
}

/** Offline replay has no signed-in actor. Keep the receipt time without inventing new activity in surviving workspaces. */
export function replayAccountDeletion(receipt: { userId: string; deletedAt: Date }) {
  return removeAccount(receipt.userId, { deletedAt: receipt.deletedAt });
}

function removeAccount(userId: string, source: { context: Context<AppEnv> } | { deletedAt: Date }) {
  return prisma.$transaction(
    async (tx) => {
      // Blocks a new session, membership or workspace for this person until the account is gone.
      const [account] = await tx.$queryRaw<{ id: string; email: string; name: string }[]>`
        SELECT id, email, name FROM "user" WHERE id=${userId} FOR UPDATE`;
      if (!account) throw new ApiError(401, 'unauthorized', 'Sign in to continue.');
      // Own rows before the owner locks: whoever is removing this member holds the row first and wants the lock second.
      await tx.$queryRaw`SELECT id FROM member WHERE "userId"=${userId} ORDER BY id FOR UPDATE`;
      const rows = await memberships(tx, userId);
      const ownedWorkspaces = owned(rows);
      await lockOrganizationOwners(
        tx,
        ownedWorkspaces.map((w) => w.id),
      );
      const workspaces = await lastOwnerOf(tx, userId, ownedWorkspaces);
      if (workspaces.length)
        throw new ApiError(
          409,
          'last_workspace_owner',
          'You are the only owner of a workspace. Make another member an owner, or delete the workspace, first.',
          { workspaces },
        );

      if ('context' in source) {
        // Ingest opens the live queue and rate limiter. An offline restore must never connect to either.
        const { audit } = await import('./ingest');
        const c = source.context;
        const name = account.name || account.email;
        for (const { organization } of rows)
          await audit(
            c,
            'member.account_deleted',
            { type: 'user', id: userId, name },
            undefined,
            { organizationId: organization.id, description: `${name} deleted their account and left the workspace` },
            tx,
          );
        // The schema removes a person's invitations with them. Say so for the ones someone could still have accepted.
        const invitations = await tx.invitation.findMany({
          where: { inviterId: userId, status: 'pending', expiresAt: { gt: new Date() } },
          select: { id: true, email: true, organizationId: true },
        });
        for (const invitation of invitations)
          await audit(
            c,
            'member.invitation.canceled',
            { type: 'invitation', id: invitation.id, name: invitation.email },
            undefined,
            {
              organizationId: invitation.organizationId,
              description: `Canceled the invitation to ${invitation.email}: ${name} deleted their account`,
            },
            tx,
          );
      }
      await tx.exportLease.updateMany({ where: { userId }, data: { invalidated: true } });
      await tx.verification.deleteMany({ where: { identifier: { in: accountVerificationIdentifiers(account) } } });
      const { deletedAt } = await tx.accountDeletion.create({ data: { userId, deletedAt: 'deletedAt' in source ? source.deletedAt : undefined } });
      // Cascades to sessions, linked accounts, memberships and invitations. The owner trigger is the backstop.
      await tx.user.delete({ where: { id: userId } });
      return { email: account.email, deletedAt };
    },
    { maxWait: 10_000, timeout: 30_000 },
  );
}
