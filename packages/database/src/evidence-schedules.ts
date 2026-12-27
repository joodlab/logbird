import { storeAuditEvent } from './audit-outbox';
import type { Prisma } from './generated/client';
import { prisma } from './index';

type Cadence = 'daily' | 'weekly' | 'monthly';

/** The UTC calendar period containing `at`: [from, to). Weeks start on Monday. */
export function evidencePeriod(cadence: Cadence, at: Date) {
  const [y, m, d] = [at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()];
  if (cadence === 'monthly') return { from: new Date(Date.UTC(y, m, 1)), to: new Date(Date.UTC(y, m + 1, 1)) };
  const start = cadence === 'weekly' ? d - ((at.getUTCDay() + 6) % 7) : d;
  return { from: new Date(Date.UTC(y, m, start)), to: new Date(Date.UTC(y, m, start + (cadence === 'weekly' ? 7 : 1))) };
}

/**
 * Opens a pending evidence request for every period that has ended, one per schedule and call (a schedule that is
 * behind catches up over the next minutes). The request still needs someone other than the schedule's creator to approve
 * it; nothing is exported or sent. Workers may run this at once: the row lock and the (schedule, from) key give one
 * request per period.
 */
export async function openScheduledEvidenceRequests(at = new Date(), limit = 100) {
  const due = await prisma.evidenceSchedule.findMany({
    where: { nextRunAt: { lte: at } },
    orderBy: { nextRunAt: 'asc' },
    take: limit,
    select: { id: true },
  });
  const result = { opened: 0, disabled: 0 };
  for (const { id } of due) {
    const outcome = await prisma.$transaction((tx) => openNext(tx, id, at));
    if (outcome) result[outcome]++;
  }
  return result;
}

async function openNext(tx: Prisma.TransactionClient, id: string, at: Date) {
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "EvidenceSchedule" WHERE id=${id} FOR UPDATE SKIP LOCKED`;
  if (!locked.length) return null;
  const schedule = await tx.evidenceSchedule.findUnique({ where: { id }, include: { project: { select: { name: true, organizationId: true } } } });
  if (!schedule?.nextRunAt || schedule.nextRunAt > at) return null;
  const { project } = schedule;
  const requester = { id: schedule.createdById, name: schedule.createdByName };
  const record = (action: string, description: string, target: { type: string; id: string }, metadata: Prisma.InputJsonObject) =>
    storeAuditEvent(
      `ws:${project.organizationId}`,
      {
        action,
        description,
        actor: { type: 'system', id: 'evidence-schedule', name: 'Evidence schedule' },
        executor: { type: 'worker', id: 'worker' },
        targets: [target, { type: 'project', id: schedule.projectId, name: project.name }],
        metadata,
      },
      tx,
    );
  const member = await tx.member.findFirst({ where: { organizationId: project.organizationId, userId: requester.id }, select: { id: true } });
  if (!member) {
    await tx.evidenceSchedule.update({ where: { id }, data: { nextRunAt: null, disabledReason: 'owner_left' } });
    await record(
      'export.schedule.disabled',
      `Stopped the ${schedule.cadence} evidence schedule of ${project.name}: ${requester.name} left the workspace`,
      { type: 'evidence_schedule', id },
      { evidenceSchedule: { id, cadence: schedule.cadence, reason: 'owner_left' } },
    );
    return 'disabled' as const;
  }
  const cadence = schedule.cadence as Cadence;
  const to = schedule.nextRunAt;
  const { from } = evidencePeriod(cadence, new Date(to.getTime() - 1));
  const request = await tx.evidenceRequest.create({
    data: {
      projectId: schedule.projectId,
      scheduleId: id,
      format: schedule.format,
      from,
      to,
      q: schedule.q,
      reason: schedule.reason,
      requestedById: requester.id,
      requestedByName: requester.name,
    },
  });
  await tx.evidenceSchedule.update({ where: { id }, data: { nextRunAt: evidencePeriod(cadence, to).to } });
  await record(
    'export.request.created',
    `Opened the ${cadence} evidence request for ${project.name} (${from.toISOString()} to ${to.toISOString()}) for ${requester.name}`,
    { type: 'evidence_request', id: request.id },
    {
      evidenceRequest: {
        id: request.id,
        scheduleId: id,
        format: schedule.format,
        from: from.toISOString(),
        to: to.toISOString(),
        requestedBy: requester,
      },
    },
  );
  return 'opened' as const;
}
