import { pendingProjectMutations } from '@logbird/clickhouse';
import { workspaceDeletionSchema } from '@logbird/contracts';
import {
  claimWorkspaceDeletion,
  hasWorkspaceRole,
  isProjectHeldError,
  ProjectBusyError,
  ProjectHeldError,
  prisma,
  releaseWorkspaceDeletion,
  renewWorkspaceDeletion,
  WORKSPACE_DELETION_LEASE_MS,
  type WorkspaceDeletion,
  withProjectLock,
} from '@logbird/database';
import { maintenanceClickhouse, purgeProjectEvents, settleProjectInserts, stopMaintenance } from './clickhouse';
import { ApiError } from './errors';
import { deleteStoredProject, deletionPending } from './project-deletion';
import { projectHasNoStoredRows } from './project-emptiness';

/** Attempts in a row that delete nothing before the deletion waits for an owner to retry it (about 25 minutes). */
const MAX_ATTEMPTS = 10;
const POLL_MS = 5000;

export const serializeWorkspaceDeletion = (row: WorkspaceDeletion) =>
  workspaceDeletionSchema.parse({
    id: row.id,
    workspaceId: row.organizationId,
    status: row.status,
    requestedAt: row.requestedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    projects: { total: row.projectsTotal, deleted: row.projectsDeleted },
    error: row.lastError,
  });

/**
 * Accepts a workspace deletion, or retries an unfinished one. Everything that can refuse it is decided here, in one
 * transaction holding the workspace row, before any event is deleted. Any active safeguard of any project refuses it.
 * After the commit the workspace is closed: its keys are revoked, its exports are invalid, and database triggers refuse
 * new projects, keys, safeguards, members and invitations. It only moves forward from there.
 */
export async function requestWorkspaceDeletion(
  input: { organizationId: string; userId: string; confirm: string | undefined },
  restoredReceipt?: Pick<WorkspaceDeletion, 'id' | 'organizationId' | 'requestedById' | 'requestedAt'>,
) {
  const { organizationId, userId } = input;
  return prisma.$transaction(async (tx) => {
    // Waits for every insert the triggers guard (they hold this row FOR KEY SHARE), so the reads below see them.
    const [workspace] = await tx.$queryRaw<{ slug: string; deletionRequestedAt: Date | null }[]>`
      SELECT slug, "deletionRequestedAt" FROM organization WHERE id=${organizationId} FOR UPDATE`;
    if (!workspace) throw new ApiError(403, 'forbidden', 'Workspace owner access required.');
    const unfinished = await tx.workspaceDeletion.findUnique({ where: { organizationId } });
    if (restoredReceipt && (restoredReceipt.organizationId !== organizationId || restoredReceipt.requestedById !== userId))
      throw new Error('Restored workspace deletion conflicts with the inventory.');
    if (restoredReceipt && unfinished) {
      // Acceptance is permanent. The requester may have deleted their own account since the fence was committed.
      if (
        unfinished.status === 'completed' ||
        workspace.deletionRequestedAt?.getTime() !== +unfinished.requestedAt ||
        unfinished.id !== restoredReceipt.id ||
        unfinished.requestedById !== userId ||
        +unfinished.requestedAt !== +restoredReceipt.requestedAt
      )
        throw new Error('Restored workspace deletion conflicts with the inventory.');
    } else {
      const member = await tx.member.findFirst({ where: { organizationId, userId }, select: { role: true } });
      if (!member || !hasWorkspaceRole(member.role, ['owner'])) throw new ApiError(403, 'forbidden', 'Workspace owner access required.');
    }
    if (input.confirm !== workspace.slug)
      throw new ApiError(422, 'confirmation_required', 'Type the workspace slug to delete the workspace and everything in it.');
    if (unfinished) {
      // A runner that holds the lease keeps it; otherwise the deletion is due now, with a fresh set of attempts.
      await tx.workspaceDeletion.updateMany({
        where: { id: unfinished.id, status: { in: ['pending', 'failed'] } },
        data: { status: 'pending', attempts: 0, nextAttemptAt: new Date(0) },
      });
      return tx.workspaceDeletion.findUniqueOrThrow({ where: { id: unfinished.id } });
    }
    const projects = await tx.project.findMany({
      where: { organizationId },
      select: { id: true, name: true, safeguards: { where: { releasedAt: null }, select: { kind: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const held = projects.filter((project) => project.safeguards.length);
    if (held.length)
      throw new ApiError(
        409,
        'project_held',
        'A project in this workspace has an active safeguard. Release it first: that takes two workspace owners.',
        { projects: held.map(({ id, name, safeguards }) => ({ id, name, safeguards: [...new Set(safeguards.map((s) => s.kind))] })) },
      );
    const now = restoredReceipt?.requestedAt ?? new Date();
    await tx.organization.update({ where: { id: organizationId }, data: { deletionRequestedAt: now } });
    await tx.apiKey.updateMany({ where: { project: { organizationId }, revokedAt: null }, data: { revokedAt: now } });
    await tx.exportLease.updateMany({ where: { workspaceId: organizationId }, data: { invalidated: true } });
    return tx.workspaceDeletion.create({
      data: {
        id: restoredReceipt?.id,
        organizationId,
        requestedById: userId,
        requestedAt: now,
        projectsTotal: projects.length,
        nextAttemptAt: new Date(0),
      },
    });
  });
}

/**
 * The last step, once no project is left. Under the lock of the workspace's own activity stream, so audit delivery cannot
 * write between the purge and the delete; afterwards the receipt's foreign key refuses it. The organization and the
 * `completed` receipt commit together.
 */
async function deleteEmptyWorkspace(deletionId: string, organizationId: string) {
  const stream = `ws:${organizationId}`;
  await withProjectLock(stream, async () => {
    await stopMaintenance(stream);
    await settleProjectInserts(stream);
    await purgeProjectEvents(stream, { settled: true });
    // The stream has no project row to carry a fence, so prove here that no DELETE is pending and no row is stored.
    const pending = await pendingProjectMutations(maintenanceClickhouse, stream);
    if (pending.length || !(await projectHasNoStoredRows(maintenanceClickhouse, stream))) throw deletionPending();
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM organization WHERE id=${organizationId} FOR UPDATE`;
        // Deleting the organization would cascade to a project whose events are still stored.
        if (await tx.project.count({ where: { organizationId } })) throw new Error('The workspace still has a project');
        await tx.auditOutbox.deleteMany({ where: { stream } });
        await tx.authAuditBudget.deleteMany({ where: { stream } });
        await tx.exportLease.deleteMany({ where: { workspaceId: organizationId } });
        await tx.exportManifest.deleteMany({ where: { organizationId } });
        await tx.session.updateMany({ where: { activeOrganizationId: organizationId }, data: { activeOrganizationId: null } });
        await tx.organization.deleteMany({ where: { id: organizationId } });
        await tx.workspaceDeletion.update({
          where: { id: deletionId },
          data: { status: 'completed', completedAt: new Date(), leaseUntil: null, lastError: null },
        });
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
  });
}

const RETRYABLE_DELETE_CODES = new Set(['LOGBIRD_DELETE_INCOMPLETE', 'LOGBIRD_DELETE_UNVERIFIED']);
/** Codes only: a storage message can quote customer data. */
function failureCode(error: unknown) {
  if (error instanceof ProjectBusyError) return 'project_busy';
  if (isProjectHeldError(error)) return new ProjectHeldError().code;
  if (error instanceof ApiError) return error.code;
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  return RETRYABLE_DELETE_CODES.has(code) ? 'delete_unverified' : 'storage_unavailable';
}

/**
 * Runs one attempt at a due deletion. Each project goes through project deletion itself, and a project that cannot be
 * deleted yet does not hold up the others. Anything unfinished is recorded and retried; nothing is ever skipped.
 * Returns the row as it is afterwards, or undefined when none was due.
 */
export async function runWorkspaceDeletion(id?: string, stopped = () => false) {
  const claim = await claimWorkspaceDeletion(id);
  if (!claim) return;
  let owned = true;
  const heartbeat = setInterval(() => {
    // An unreachable database is not a lost claim: the lease has slack, and the project locks exclude a second runner.
    renewWorkspaceDeletion(claim.id, claim.attempts).then(
      (renewed) => (owned = renewed),
      () => undefined,
    );
  }, WORKSPACE_DELETION_LEASE_MS / 4);
  heartbeat.unref();
  let deleted = 0;
  let failure: unknown;
  try {
    const projects = await prisma.project.findMany({
      where: { organizationId: claim.organizationId },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    // The triggers keep safeguards out of a closed workspace. If one is there all the same, stop before the first project.
    if (await prisma.projectSafeguard.count({ where: { project: { organizationId: claim.organizationId }, releasedAt: null } }))
      throw new ProjectHeldError();
    for (const project of projects) {
      if (stopped() || !owned) break;
      try {
        const done = await deleteStoredProject(project.id, async (tx) => {
          await tx.workspaceDeletion.update({ where: { id: claim.id }, data: { projectsDeleted: { increment: 1 } } });
        });
        if (done) deleted++;
      } catch (error) {
        failure ??= error;
      }
    }
    if (!failure && !stopped() && owned) {
      await deleteEmptyWorkspace(claim.id, claim.organizationId);
      console.log(JSON.stringify({ level: 'info', event: 'workspace_deletion.completed', id: claim.id }));
    }
  } catch (error) {
    failure = error;
  } finally {
    clearInterval(heartbeat);
  }
  const error = failure ? failureCode(failure) : null;
  const attempts = deleted ? 0 : claim.attempts;
  // A safeguard on a closed workspace should be impossible. If one is there, a person has to look.
  const status = error === 'project_held' || attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
  const retryAfter = failure instanceof ApiError ? failure.retryAfter : undefined;
  const delayMs = error ? (retryAfter ?? Math.min(300, 5 * 2 ** attempts)) * 1000 : 0;
  // Changes nothing when the deletion completed or another runner took it over.
  await releaseWorkspaceDeletion(claim, { status, error, delayMs, attempts });
  if (error)
    console.warn(
      JSON.stringify({ level: status === 'failed' ? 'error' : 'warn', event: 'workspace_deletion.unfinished', id: claim.id, status, error }),
    );
  return prisma.workspaceDeletion.findUniqueOrThrow({ where: { id: claim.id } });
}

/** Every replica runs this. It only ever continues deletions an owner requested. */
export function startWorkspaceDeletionRunner() {
  let stopped = false;
  let running: Promise<void> | undefined;
  const wake = () => {
    if (stopped || running) return;
    running = runWorkspaceDeletion(undefined, () => stopped)
      .then(() => undefined)
      .catch(() => console.warn(JSON.stringify({ level: 'warn', event: 'workspace_deletion.runner_unavailable' })))
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(wake, POLL_MS);
  timer.unref();
  wake();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
