import { Prisma } from './generated/client';
import { prisma } from './index';

export const WORKSPACE_DELETING = {
  code: 'workspace_deleting',
  message: 'This workspace is being deleted.',
} as const;

/** Whether an error (from Prisma, with any cause chain) is the refusal of the `*_workspace_deletion_fence` triggers. */
export function isWorkspaceDeletingError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    const e = current as { message?: unknown; code?: unknown; cause?: unknown; meta?: unknown };
    if (e.code === 'LB424' || /logbird_workspace_deleting/.test(`${String(e.message ?? '')} ${JSON.stringify(e.meta ?? '')}`)) return true;
    current = e.cause;
  }
  return false;
}

/** How long a runner owns a deletion without renewing it. A crashed runner's deletion is taken over after this. */
export const WORKSPACE_DELETION_LEASE_MS = 120_000;

/** Claims one due deletion, or `id` when it is due. `attempts` identifies the claim: a later one supersedes it. */
export async function claimWorkspaceDeletion(id?: string) {
  const [row] = await prisma.$queryRaw<{ id: string; organizationId: string; attempts: number }[]>(Prisma.sql`
    UPDATE "WorkspaceDeletion" SET status='running', attempts=attempts+1,
      "leaseUntil"=(clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${WORKSPACE_DELETION_LEASE_MS / 1000}::float8)
    WHERE id=(
      SELECT id FROM "WorkspaceDeletion"
      WHERE status IN ('pending','running') AND "nextAttemptAt"<=(clock_timestamp() AT TIME ZONE 'UTC')
        AND ("leaseUntil" IS NULL OR "leaseUntil"<(clock_timestamp() AT TIME ZONE 'UTC'))
        ${id ? Prisma.sql`AND id=${id}` : Prisma.empty}
      ORDER BY "nextAttemptAt" LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id, "organizationId", attempts`);
  return row;
}

/** False once another runner has taken the deletion over. */
export async function renewWorkspaceDeletion(id: string, attempts: number) {
  const renewed = await prisma.$executeRaw`UPDATE "WorkspaceDeletion"
    SET "leaseUntil"=(clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${WORKSPACE_DELETION_LEASE_MS / 1000}::float8)
    WHERE id=${id} AND status='running' AND attempts=${attempts}`;
  return renewed === 1;
}

/** Gives a claim back: due again after `delayMs`, or `failed` until an owner retries. Progress resets the attempts. */
export async function releaseWorkspaceDeletion(
  claim: { id: string; attempts: number },
  outcome: { status: 'pending' | 'failed'; error: string | null; delayMs: number; attempts: number },
) {
  await prisma.$executeRaw`UPDATE "WorkspaceDeletion"
    SET status=${outcome.status}, "lastError"=${outcome.error}, attempts=${outcome.attempts}, "leaseUntil"=NULL,
      "nextAttemptAt"=(clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${outcome.delayMs / 1000}::float8)
    WHERE id=${claim.id} AND status='running' AND attempts=${claim.attempts}`;
}

/**
 * The lock the `member_lock_organization_owners` trigger takes, taken up front and in one order for every workspace a
 * person owns: two people with workspaces in common can then delete their accounts at once without a deadlock.
 */
export async function lockOrganizationOwners(tx: Prisma.TransactionClient, organizationIds: readonly string[]) {
  for (const id of [...new Set(organizationIds)].sort())
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`logbird.organization-owners:${id}`}, 0))`;
}
