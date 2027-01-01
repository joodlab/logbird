import { assertDeletionAllowed, type Prisma, type Project, prisma, withProjectLock } from '@logbird/database';
import { beginDestructiveMaintenance, reconcileDestructiveMaintenance } from '@logbird/worker/destructive-maintenance';
import { maintenanceClickhouse, purgeProjectEvents, settleProjectInserts, stopMaintenance } from './clickhouse';
import { ApiError } from './errors';
import { invalidateSetup } from './setup-cache';

export const deletionPending = () =>
  new ApiError(503, 'deletion_pending', "The event store is still deleting this project's events. Retry in about a minute.", undefined, 60);

/**
 * The one way to delete a project: safeguards, then its events in ClickHouse, then the row, all under its exclusive lock.
 * `record` runs in the transaction that deletes the row. Safe to repeat after a failure. False when it was already gone.
 */
export async function deleteStoredProject(projectId: string, record: (tx: Prisma.TransactionClient, project: Project) => Promise<void>) {
  // Exclusive project lock: ingest (shared lock) cannot claim or insert for this project until it is gone.
  return withProjectLock(projectId, async () => {
    const project = await prisma.project.findUnique({ where: { id: projectId } });
    if (!project) return false;
    await assertDeletionAllowed(projectId);
    await beginDestructiveMaintenance(projectId);
    // Any failure leaves the fence: an ambiguous CH response can outlive this lock.
    await stopMaintenance(projectId);
    await settleProjectInserts(projectId);
    await purgeProjectEvents(projectId, { settled: true });
    // The project row (and with it the fence) goes only once ClickHouse has nothing pending for it: a mutation that
    // later fails or is cancelled must still find the fence (#268).
    if (!(await reconcileDestructiveMaintenance(maintenanceClickhouse, projectId))) throw deletionPending();
    await prisma.$transaction(async (tx) => {
      await record(tx, project);
      await tx.project.delete({ where: { id: projectId } });
    });
    invalidateSetup(projectId);
    return true;
  });
}
