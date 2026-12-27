import { withPrismaAudit } from '@logbird/prisma';
import type { AuditCarrier } from '@logbird/sdk/integration';
import { type ConnectionOptions, type Job, Worker } from 'bullmq';
import type { Db } from './db';
import { auditForJob } from './logbird/worker';

export interface GuestSync {
  guestId: string;
  tier: string;
  /** From `c.var.audit.carrier()` when a request enqueues the job, so that its events name who asked for it. */
  carrier?: AuditCarrier;
}

export async function syncGuest(db: Db, job: Pick<Job<GuestSync>, 'id' | 'name' | 'queueName' | 'attemptsMade' | 'data'>) {
  const { guestId, tier, carrier } = job.data;
  const audit = auditForJob(job, carrier);
  await withPrismaAudit(audit.untyped, () => db.guest.update({ where: { id: guestId }, data: { tier } }));
  audit('guest.tier_synced', { targets: [{ type: 'guest', id: guestId }] });
}

export const startWorker = (db: Db, connection: ConnectionOptions) => new Worker('guest-sync', (job) => syncGuest(db, job), { connection });
