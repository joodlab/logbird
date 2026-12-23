import type { Prisma } from './generated/client';
import { prisma } from './index';

type Db = Pick<Prisma.TransactionClient, 'projectSafeguard'>;
/** Kinds that stop someone deleting events early. Only `legal_hold` also stops retention itself. */
const DELETION_LOCKS = ['retention_lock', 'legal_hold'];

export class ProjectHeldError extends Error {
  readonly code = 'project_held';
  constructor(message = 'This project has a retention lock or a legal hold. Release it first: that takes two workspace owners.') {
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
export const onLegalHold = (projectId: string, db: Db = prisma) => active(projectId, ['legal_hold'], db);
export const exportApprovalRequired = (projectId: string, db: Db = prisma) => active(projectId, ['export_approval'], db);

/** The database's own refusal (trigger "Project_safeguard_fence"), from Prisma with any cause chain. */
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
