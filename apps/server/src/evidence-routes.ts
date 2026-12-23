import { compileQuery } from '@logbird/clickhouse';
import {
  createEvidenceRequestSchema,
  createEvidenceScheduleSchema,
  createSafeguardSchema,
  decideEvidenceRequestSchema,
  EVENT_STORAGE_LIMIT_DAYS,
  EVIDENCE_APPROVAL_DAYS,
  type EvidenceCadence,
  evidenceRequestListResponseSchema,
  evidenceRequestSchema,
  evidenceScheduleListResponseSchema,
  evidenceScheduleSchema,
  type SafeguardKind,
  safeguardListResponseSchema,
  safeguardSchema,
} from '@logbird/contracts';
import {
  type EvidenceRequest,
  type EvidenceSchedule,
  evidencePeriod,
  hasWorkspaceRole,
  type Prisma,
  type ProjectSafeguard,
  prisma,
  withProjectLock,
} from '@logbird/database';
import { type Context, Hono } from 'hono';
import { validator } from 'hono-openapi';
import type { ZodType } from 'zod';
import { ApiError } from './errors';
import { audit } from './ingest';
import { requireProjectAccess, requireSession } from './middlewares';
import { hasAdminRole } from './middlewares/require-role';
import { doc, routeDoc } from './openapi';
import type { AppEnv } from './types';

const LIST_LIMIT = 200;
const KIND_NAMES: Record<SafeguardKind, string> = {
  retention_lock: 'retention lock',
  retention_pause: 'retention pause',
  export_approval: 'export approval rule',
};
const body = <T extends ZodType>(schema: T) =>
  validator('json', schema, (result) => {
    if (!result.success) throw new ApiError(422, 'validation_error', 'Invalid request body.', result.error);
  });
const person = (id: string | null, name: string | null) => (id === null ? null : { id, name: name ?? '' });
const me = (c: Context<AppEnv>) => ({ id: c.get('user').id, name: c.get('user').name || c.get('user').email });
const iso = (at: Date | null) => at?.toISOString() ?? null;

const serializeSafeguard = (row: ProjectSafeguard) =>
  safeguardSchema.parse({
    ...row,
    storageLimitDays: row.kind === 'export_approval' ? null : EVENT_STORAGE_LIMIT_DAYS,
    createdBy: person(row.createdById, row.createdByName),
    createdAt: iso(row.createdAt),
    releaseRequestedBy: person(row.releaseRequestedById, row.releaseRequestedByName),
    releaseRequestedAt: iso(row.releaseRequestedAt),
    releasedBy: person(row.releasedById, row.releasedByName),
    releasedAt: iso(row.releasedAt),
  });
const serializeRequest = (row: EvidenceRequest) =>
  evidenceRequestSchema.parse({
    ...row,
    from: iso(row.from),
    to: iso(row.to),
    status: row.status === 'approved' && row.expiresAt && row.expiresAt <= new Date() ? 'expired' : row.status,
    requestedBy: person(row.requestedById, row.requestedByName),
    createdAt: iso(row.createdAt),
    decidedBy: person(row.decidedById, row.decidedByName),
    decidedAt: iso(row.decidedAt),
    expiresAt: iso(row.expiresAt),
    lastExportedAt: iso(row.lastExportedAt),
  });
const serializeSchedule = (row: EvidenceSchedule) =>
  evidenceScheduleSchema.parse({
    ...row,
    createdBy: person(row.createdById, row.createdByName),
    createdAt: iso(row.createdAt),
    nextRunAt: iso(row.nextRunAt),
  });

/** One audited change. The record commits with it, or neither does. */
function record(
  c: Context<AppEnv>,
  tx: Prisma.TransactionClient,
  action: string,
  description: string,
  target: { type: string; id: string },
  metadata: Prisma.InputJsonObject,
) {
  const project = c.get('project');
  return audit(
    c,
    action,
    target,
    undefined,
    { targets: [target, { type: 'project', id: project.id, name: project.name }], description, metadata },
    tx,
  );
}
const recordSafeguard = (c: Context<AppEnv>, tx: Prisma.TransactionClient, change: string, verb: string, row: ProjectSafeguard) =>
  record(
    c,
    tx,
    `project.safeguard.${change}`,
    `${verb} the ${KIND_NAMES[row.kind as SafeguardKind]} on ${c.get('project').name}: ${row.reason}`,
    { type: 'project_safeguard', id: row.id },
    {
      safeguard: {
        id: row.id,
        kind: row.kind,
        reason: row.reason,
        releaseRequestedBy: person(row.releaseRequestedById, row.releaseRequestedByName),
      },
    },
  );
const recordRequest = (c: Context<AppEnv>, tx: Prisma.TransactionClient, change: string, verb: string, row: EvidenceRequest) =>
  record(
    c,
    tx,
    `export.request.${change}`,
    `${verb} the evidence request for ${c.get('project').name} (${row.from.toISOString()} to ${row.to.toISOString()})`,
    { type: 'evidence_request', id: row.id },
    {
      evidenceRequest: {
        id: row.id,
        scheduleId: row.scheduleId,
        format: row.format,
        from: row.from.toISOString(),
        to: row.to.toISOString(),
        q: row.q,
        reason: row.reason,
        requestedBy: person(row.requestedById, row.requestedByName),
        note: row.decisionNote,
      },
    },
  );

/** Safeguards change under the exclusive project lock, which every deletion and export admission also takes. */
const changeSafeguard = (c: Context<AppEnv>, change: (tx: Prisma.TransactionClient, row: ProjectSafeguard) => Promise<ProjectSafeguard>) =>
  withProjectLock(c.get('project').id, () =>
    prisma.$transaction(async (tx) => {
      const row = await tx.projectSafeguard.findFirst({ where: { id: c.req.param('safeguardId'), projectId: c.get('project').id } });
      if (!row) throw new ApiError(404, 'not_found', 'Safeguard not found.');
      if (row.releasedAt) throw new ApiError(409, 'safeguard_released', 'This safeguard is already released.');
      return change(tx, row);
    }),
  );

async function decide(c: Context<AppEnv>, status: 'approved' | 'rejected', note?: string) {
  const projectId = c.get('project').id;
  const id = c.req.param('requestId') ?? '';
  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const user = me(c);
    // Compare-and-set: of two concurrent decisions, one wins and the other gets 409.
    const { count } = await tx.evidenceRequest.updateMany({
      where: { id, projectId, status: 'pending', requestedById: { not: user.id } },
      data: {
        status,
        decidedById: user.id,
        decidedByName: user.name,
        decidedAt: now,
        decisionNote: note || null,
        expiresAt: status === 'approved' ? new Date(now.getTime() + EVIDENCE_APPROVAL_DAYS * 86_400_000) : null,
      },
    });
    const row = await tx.evidenceRequest.findFirst({ where: { id, projectId } });
    if (!row) throw new ApiError(404, 'not_found', 'Evidence request not found.');
    if (!count && row.status === 'pending')
      throw new ApiError(403, 'second_person_required', 'Someone other than the requester must decide an evidence request.');
    if (!count) throw new ApiError(409, 'already_decided', 'This evidence request is no longer pending.');
    await recordRequest(c, tx, status, status === 'approved' ? 'Approved' : 'Rejected', row);
    return serializeRequest(row);
  });
}

export const evidenceRoutes = new Hono<AppEnv>()
  .use('*', requireSession)
  .use('/projects/:projectId/*', requireProjectAccess)
  .get('/projects/:projectId/safeguards', doc('List project safeguards', safeguardListResponseSchema), async (c) => {
    // Active first, so the limit never hides one.
    const rows = await prisma.projectSafeguard.findMany({
      where: { projectId: c.get('project').id },
      orderBy: [{ releasedAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }],
      take: LIST_LIMIT,
    });
    return c.json({ data: rows.map(serializeSafeguard) });
  })
  .post('/projects/:projectId/safeguards', doc('Place project safeguard', safeguardSchema, 201), body(createSafeguardSchema), async (c) => {
    const projectId = c.get('project').id;
    const user = me(c);
    const input = c.req.valid('json');
    const row = await withProjectLock(projectId, () =>
      prisma.$transaction(async (tx) => {
        const project = await tx.project.findUniqueOrThrow({ where: { id: projectId }, select: { exportDeleteStartedAt: true } });
        // DELETEs already submitted to ClickHouse cannot be taken back, whichever server version submitted them.
        if (input.kind !== 'export_approval' && project.exportDeleteStartedAt)
          throw new ApiError(
            409,
            'deletion_in_progress',
            'Events of this project are being deleted. Nothing was placed: retry in about a minute, then check which events remain.',
            undefined,
            60,
          );
        const created = await tx.projectSafeguard.create({
          data: {
            ...input,
            projectId,
            createdById: user.id,
            createdByName: user.name,
          },
        });
        await recordSafeguard(c, tx, 'placed', 'Placed', created);
        return created;
      }),
    );
    return c.json(serializeSafeguard(row), 201);
  })
  .post('/projects/:projectId/safeguards/:safeguardId/release-request', doc('Ask to release a safeguard', safeguardSchema), async (c) => {
    const user = me(c);
    const row = await changeSafeguard(c, async (tx, current) => {
      if (current.releaseRequestedAt)
        throw new ApiError(409, 'release_already_requested', 'A release is already requested. Another owner can confirm it.');
      const updated = await tx.projectSafeguard.update({
        where: { id: current.id },
        data: { releaseRequestedById: user.id, releaseRequestedByName: user.name, releaseRequestedAt: new Date() },
      });
      await recordSafeguard(c, tx, 'release_requested', 'Asked to release', updated);
      return updated;
    });
    return c.json(serializeSafeguard(row));
  })
  .delete('/projects/:projectId/safeguards/:safeguardId/release-request', doc('Withdraw a safeguard release', safeguardSchema), async (c) => {
    const row = await changeSafeguard(c, async (tx, current) => {
      if (!current.releaseRequestedAt) throw new ApiError(409, 'release_not_requested', 'No release is requested for this safeguard.');
      await recordSafeguard(c, tx, 'release_withdrawn', 'Withdrew the request to release', current);
      return tx.projectSafeguard.update({
        where: { id: current.id },
        data: { releaseRequestedById: null, releaseRequestedByName: null, releaseRequestedAt: null },
      });
    });
    return c.json(serializeSafeguard(row));
  })
  .post('/projects/:projectId/safeguards/:safeguardId/release', doc('Confirm a safeguard release', safeguardSchema), async (c) => {
    const user = me(c);
    const row = await changeSafeguard(c, async (tx, current) => {
      if (!current.releaseRequestedById) throw new ApiError(409, 'release_not_requested', 'Another workspace owner must ask for the release first.');
      if (current.releaseRequestedById === user.id)
        throw new ApiError(403, 'second_person_required', 'A different workspace owner must confirm this release.');
      const requester = await tx.member.findFirst({
        where: { organizationId: c.get('project').organizationId, userId: current.releaseRequestedById },
        select: { role: true },
      });
      if (!requester || !hasWorkspaceRole(requester.role, ['owner']))
        throw new ApiError(409, 'release_request_stale', 'Whoever asked for this release is no longer an owner. Withdraw it and ask again.');
      const updated = await tx.projectSafeguard.update({
        where: { id: current.id },
        data: { releasedById: user.id, releasedByName: user.name, releasedAt: new Date() },
      });
      await recordSafeguard(c, tx, 'released', 'Released', updated);
      return updated;
    });
    return c.json(serializeSafeguard(row));
  })
  .get('/projects/:projectId/evidence-requests', doc('List evidence requests', evidenceRequestListResponseSchema), async (c) => {
    const rows = await prisma.evidenceRequest.findMany({
      where: { projectId: c.get('project').id },
      orderBy: { createdAt: 'desc' },
      take: LIST_LIMIT,
    });
    return c.json({ data: rows.map(serializeRequest) });
  })
  .post(
    '/projects/:projectId/evidence-requests',
    doc('Request evidence', evidenceRequestSchema, 201),
    body(createEvidenceRequestSchema),
    async (c) => {
      const input = c.req.valid('json');
      compileQuery(input.q);
      const user = me(c);
      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.evidenceRequest.create({
          data: { ...input, projectId: c.get('project').id, requestedById: user.id, requestedByName: user.name },
        });
        await recordRequest(c, tx, 'created', 'Opened', created);
        return created;
      });
      return c.json(serializeRequest(row), 201);
    },
  )
  .post(
    '/projects/:projectId/evidence-requests/:requestId/approve',
    doc('Approve evidence request', evidenceRequestSchema),
    body(decideEvidenceRequestSchema),
    async (c) => c.json(await decide(c, 'approved', c.req.valid('json').note)),
  )
  .post(
    '/projects/:projectId/evidence-requests/:requestId/reject',
    doc('Reject evidence request', evidenceRequestSchema),
    body(decideEvidenceRequestSchema),
    async (c) => c.json(await decide(c, 'rejected', c.req.valid('json').note)),
  )
  .post('/projects/:projectId/evidence-requests/:requestId/cancel', doc('Cancel evidence request', evidenceRequestSchema), async (c) => {
    const where = { id: c.req.param('requestId'), projectId: c.get('project').id };
    const row = await prisma.$transaction(async (tx) => {
      const current = await tx.evidenceRequest.findFirst({ where });
      if (!current) throw new ApiError(404, 'not_found', 'Evidence request not found.');
      if (current.requestedById !== c.get('user').id && !hasAdminRole(c.get('member').role))
        throw new ApiError(403, 'forbidden', 'Only the requester, or a workspace owner or admin, can cancel an evidence request.');
      // Canceling an approved request withdraws the approval.
      const { count } = await tx.evidenceRequest.updateMany({
        where: { ...where, status: { in: ['pending', 'approved'] } },
        data: { status: 'canceled' },
      });
      if (!count) throw new ApiError(409, 'already_decided', 'This evidence request is already rejected or canceled.');
      const canceled = await tx.evidenceRequest.findUniqueOrThrow({ where: { id: current.id } });
      await recordRequest(c, tx, 'canceled', 'Canceled', canceled);
      return canceled;
    });
    return c.json(serializeRequest(row));
  })
  .get('/projects/:projectId/evidence-schedules', doc('List evidence schedules', evidenceScheduleListResponseSchema), async (c) => {
    const rows = await prisma.evidenceSchedule.findMany({
      where: { projectId: c.get('project').id },
      orderBy: { createdAt: 'desc' },
      take: LIST_LIMIT,
    });
    return c.json({ data: rows.map(serializeSchedule) });
  })
  .post(
    '/projects/:projectId/evidence-schedules',
    doc('Create evidence schedule', evidenceScheduleSchema, 201),
    body(createEvidenceScheduleSchema),
    async (c) => {
      const input = c.req.valid('json');
      compileQuery(input.q);
      const user = me(c);
      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.evidenceSchedule.create({
          data: {
            ...input,
            projectId: c.get('project').id,
            createdById: user.id,
            createdByName: user.name,
            nextRunAt: evidencePeriod(input.cadence, new Date()).to,
          },
        });
        await recordSchedule(c, tx, 'created', 'Created', created);
        return created;
      });
      return c.json(serializeSchedule(row), 201);
    },
  )
  .delete(
    '/projects/:projectId/evidence-schedules/:scheduleId',
    routeDoc('Delete evidence schedule', { responses: { 204: { description: 'Deleted; requests it opened stay' } } }),
    async (c) => {
      await prisma.$transaction(async (tx) => {
        const row = await tx.evidenceSchedule.findFirst({ where: { id: c.req.param('scheduleId'), projectId: c.get('project').id } });
        if (!row || !(await tx.evidenceSchedule.deleteMany({ where: { id: row.id } })).count)
          throw new ApiError(404, 'not_found', 'Evidence schedule not found.');
        await recordSchedule(c, tx, 'deleted', 'Deleted', row);
      });
      return c.body(null, 204);
    },
  );

function recordSchedule(c: Context<AppEnv>, tx: Prisma.TransactionClient, change: string, verb: string, row: EvidenceSchedule) {
  return record(
    c,
    tx,
    `export.schedule.${change}`,
    `${verb} the ${row.cadence as EvidenceCadence} evidence schedule of ${c.get('project').name}`,
    { type: 'evidence_schedule', id: row.id },
    { evidenceSchedule: { id: row.id, cadence: row.cadence, format: row.format, q: row.q, reason: row.reason } },
  );
}
