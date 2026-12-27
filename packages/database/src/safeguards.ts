import type { Prisma } from './generated/client';
import { prisma } from './index';

type Db = Pick<Prisma.TransactionClient, 'projectSafeguard'>;
/** Kinds that stop someone deleting events early. Only `retention_pause` also stops Logbird's own retention. */
const DELETION_LOCKS = ['retention_lock', 'retention_pause'];

export class ProjectHeldError extends Error {
  readonly code = 'project_held';
  constructor(message = 'This project has a retention lock or a retention pause. Release it first: that takes two workspace owners.') {
    super(message);
    this.name = 'ProjectHeldError';
  }
}

const active = async (projectId: string, kinds: string[], db: Db) =>
  Boolean(await db.projectSafeguard.findFirst({ where: { projectId, releasedAt: null, kind: { in: kinds } }, select: { id: true } }));

/** Call under the exclusive project lock, before anything is deleted: safeguards are placed under the same lock. */
export async function assertDeletionAllowed(projectId: string, db: Db = prisma) {
  if (await active(projectId, DELETION_LOCKS, db)) throw new ProjectHeldError();
}
export const retentionPaused = (projectId: string, db: Db = prisma) => active(projectId, ['retention_pause'], db);
export const exportApprovalRequired = (projectId: string, db: Db = prisma) => active(projectId, ['export_approval'], db);

/** The database's own refusal (triggers "Project_safeguard_fence" and "Project_deletion_fence"), from Prisma with any cause chain. */
export function isProjectHeldError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    const e = current as { message?: unknown; code?: unknown; cause?: unknown; meta?: unknown };
    if (
      e.code === 'project_held' ||
      e.code === 'LB423' ||
      /logbird_project_safeguard/.test(`${String(e.message ?? '')} ${JSON.stringify(e.meta ?? '')}`)
    )
      return true;
    current = e.cause;
  }
  return false;
}
