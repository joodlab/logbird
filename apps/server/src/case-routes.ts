import {
  type CaseRecordRef,
  caseDetailSchema,
  caseSearchResponseSchema,
  caseSearchSchema,
  createCaseSchema,
  customerSummarySchema,
  internalSummarySchema,
  listCasesResponseSchema,
  listCasesSchema,
  relatedEvidenceResponseSchema,
  relatedEvidenceSchema,
  reopenCaseSchema,
  resolveCaseSchema,
  shareCaseSchema,
  supportLookupResponseSchema,
  supportLookupSchema,
  supportSettingsSchema,
  updateCaseEvidenceSchema,
  updateCaseSchema,
  updateSupportSettingsSchema,
} from '@logbird/contracts';
import { Prisma, prisma } from '@logbird/database';
import { type Context, Hono } from 'hono';
import { validator } from 'hono-openapi';
import type { z } from 'zod';
import {
  addEvidence,
  auditCase,
  caseDetail,
  type CaseChange,
  type CaseRow,
  changeCase,
  currentMember,
  listCases,
  openCase,
  requireStatus,
  supportSettings,
  visibleTo,
  workspaceMembers,
} from './case-access';
import { type CaseScope, evidenceOf, historyHorizon, lookupReference, readCaseEvents, relatedEvidence, searchCase } from './case-evidence';
import { customerSummary, internalSummary } from './case-summary';
import { ApiError } from './errors';
import { audit, requireProjectReadable } from './ingest';
import { requireProjectAccess, requireSession } from './middlewares';
import { doc } from './openapi';
import type { AppEnv } from './types';
import { chargeQuery } from './usage-metering';

const base = '/projects/:projectId/cases';
const one = `${base}/:caseId` as const;
const json = <T extends z.ZodType>(schema: T) =>
  validator('json', schema, (result) => {
    if (!result.success) throw new ApiError(422, 'validation_error', 'Invalid request body.', result.error);
  });

const scopeOf = (c: Context<AppEnv>, row: Pick<CaseRow, 'tenantId' | 'environment'>): CaseScope => ({
  projectId: c.get('project').id,
  retentionDays: c.get('project').retentionDays,
  tenantId: row.tenantId,
  environment: row.environment,
});
/** Opens a case for a read of its events, once the project's store is readable. Counts as one query of the workspace. */
async function readable(c: Context<AppEnv>) {
  const { row } = await openCase(c);
  await chargeQuery(c);
  await requireProjectReadable(row.projectId);
  return { row, scope: scopeOf(c, row) };
}
/**
 * Every id must be readable inside the case right now. The answer does not say why one is not. It returns no event data,
 * so it is not a query: a case can still be changed and resolved at the monthly query limit.
 */
async function requireReadable(scope: CaseScope, ids: readonly string[]) {
  if (!ids.length) return;
  await requireProjectReadable(scope.projectId);
  const found = await readCaseEvents(scope, ids);
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) throw new ApiError(422, 'evidence_unavailable', 'Some events cannot be read in this case.', { eventIds: missing });
}
const recordColumns = (record: CaseRecordRef | null) => ({ recordType: record?.type ?? null, recordId: record?.id ?? null });

async function summaryInput(c: Context<AppEnv>) {
  const { row, scope } = await readable(c);
  const events = await readCaseEvents(
    scope,
    row.evidence.map((entry) => entry.eventId),
  );
  return {
    scope,
    input: {
      selected: row.evidence,
      evidence: evidenceOf(scope, events.values()),
      record: row.recordType !== null && row.recordId !== null ? { type: row.recordType, id: row.recordId } : null,
      now: new Date(),
    },
  };
}

export const caseRoutes = new Hono<AppEnv>()
  .use('*', requireSession)
  .use(base, requireProjectAccess)
  .use(`${base}/*`, requireProjectAccess)
  .use('/projects/:projectId/support/*', requireProjectAccess)
  .get('/projects/:projectId/support/settings', doc('Support settings', supportSettingsSchema), async (c) =>
    c.json(await supportSettings(c.get('project').id)),
  )
  .patch(
    '/projects/:projectId/support/settings',
    doc('Update support settings', supportSettingsSchema),
    json(updateSupportSettingsSchema),
    async (c) => {
      const projectId = c.get('project').id;
      const before = await supportSettings(projectId);
      const after = { ...before, ...c.req.valid('json') };
      await prisma.$transaction(async (tx) => {
        await tx.supportSettings.upsert({ where: { projectId }, create: { projectId, ...after }, update: c.req.valid('json') });
        const changes = (['ticketUrlTemplate', 'customerPolicy'] as const)
          .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
          .map((field) => ({ field, before: before[field], after: after[field] }));
        await audit(c, 'support_settings.updated', { type: 'project', id: projectId, name: c.get('project').name }, changes, undefined, tx);
      });
      return c.json(after);
    },
  )
  .post(
    '/projects/:projectId/support/lookup',
    doc('Find the customer behind a reference', supportLookupResponseSchema),
    json(supportLookupSchema),
    async (c) => {
      await chargeQuery(c);
      await requireProjectReadable(c.get('project').id);
      return c.json(await lookupReference(c.get('project').id, c.req.valid('json')));
    },
  )
  .post(`${base}/list`, doc('List support cases', listCasesResponseSchema), json(listCasesSchema), async (c) => {
    const { limit, cursor, assignedToMe, ...filter } = c.req.valid('json');
    const who = await currentMember(c);
    const where = { projectId: c.get('project').id, ...filter, ...(assignedToMe ? { assigneeMemberId: who.id } : {}), AND: visibleTo(who) };
    return c.json(await listCases(where, limit, cursor));
  })
  .post(base, doc('Open a support case', caseDetailSchema, 201), json(createCaseSchema), async (c) => {
    const { record, question, evidenceIds = [], ...fields } = c.req.valid('json');
    const ids = [...new Set(evidenceIds)];
    await requireReadable(scopeOf(c, fields), ids);
    const userId = c.get('user').id;
    const id = await prisma.$transaction(async (tx) => {
      const { id: creatorMemberId } = await currentMember(c, tx);
      const created = await tx.investigationCase.create({
        data: {
          ...fields,
          ...recordColumns(record ?? null),
          ...(question ? { question } : {}),
          projectId: c.get('project').id,
          createdById: userId,
          creatorMemberId,
          evidence: { create: ids.map((eventId) => ({ eventId, addedById: userId })) },
          history: { create: { type: 'opened', actorId: userId, details: ids.length ? { evidenceIds: ids } : {} } },
        },
      });
      await auditCase(c, 'opened', created.id, tx);
      return created.id;
    });
    return c.json(await caseDetail(c, id), 201);
  })
  .get(one, doc('Support case', caseDetailSchema), async (c) => c.json(await caseDetail(c)))
  .patch(one, doc('Update a support case', caseDetailSchema), json(updateCaseSchema), async (c) => {
    const { revision, record, question, assigneeMemberId, visibility, ...fields } = c.req.valid('json');
    const manage = assigneeMemberId !== undefined || visibility !== undefined;
    return c.json(
      await changeCase(c, revision, manage ? 'manage' : 'edit', async (tx, row) => {
        const history: CaseChange['history'] = [];
        const edited = Object.keys(fields)
          .concat(record === undefined ? [] : 'record', question === undefined ? [] : 'question')
          .sort();
        // What a resolution rests on stays as it was resolved.
        if (record !== undefined) requireStatus(row, 'open');
        if (edited.length) history.push({ type: 'updated', details: { fields: edited } });
        if (assigneeMemberId !== undefined) {
          const assignee = assigneeMemberId && (await workspaceMembers(c, tx, [assigneeMemberId])).get(assigneeMemberId);
          history.push({ type: 'assigned', details: { assignee: assignee || null } });
        }
        if (visibility !== undefined) history.push({ type: 'shared', details: { fields: ['visibility'] } });
        return {
          data: {
            ...fields,
            ...(record === undefined ? {} : recordColumns(record)),
            ...(question === undefined ? {} : { question: question ?? Prisma.DbNull }),
            ...(assigneeMemberId === undefined ? {} : { assigneeMemberId }),
            ...(visibility === undefined ? {} : { visibility }),
          },
          history,
          metadata: { ...(assigneeMemberId === undefined ? {} : { assigneeMemberId }), ...(visibility === undefined ? {} : { visibility }) },
        };
      }),
    );
  })
  .put(`${one}/grants`, doc('Share a support case', caseDetailSchema), json(shareCaseSchema), async (c) => {
    const { revision, grants } = c.req.valid('json');
    return c.json(
      await changeCase(c, revision, 'manage', async (tx, row) => {
        await workspaceMembers(
          c,
          tx,
          grants.map((grant) => grant.memberId),
        );
        await tx.caseGrant.deleteMany({ where: { caseId: row.id } });
        await tx.caseGrant.createMany({ data: grants.map((grant) => ({ ...grant, caseId: row.id })) });
        return { history: [{ type: 'shared', details: { fields: ['grants'] } }], metadata: { grants } };
      }),
    );
  })
  .post(`${one}/evidence`, doc('Change case evidence', caseDetailSchema), json(updateCaseEvidenceSchema), async (c) => {
    const { revision, set, remove } = c.req.valid('json');
    const { row: opened } = await openCase(c);
    const held = new Set(opened.evidence.map((entry) => entry.eventId));
    // An event already in the case can still be unselected after it is gone.
    await requireReadable(
      scopeOf(c, opened),
      set.filter((entry) => entry.forCustomer || !held.has(entry.eventId)).map((entry) => entry.eventId),
    );
    return c.json(
      await changeCase(c, revision, 'edit', async (tx, row) => {
        requireStatus(row, 'open');
        await addEvidence(c, tx, row, set, remove);
        await tx.caseEvidence.deleteMany({ where: { caseId: row.id, eventId: { in: remove } } });
        return { history: [{ type: 'evidence_changed', details: { evidenceIds: set.map((entry) => entry.eventId), removedIds: remove } }] };
      }),
    );
  })
  .post(`${one}/search`, doc('Search inside a support case', caseSearchResponseSchema), json(caseSearchSchema), async (c) => {
    const { scope } = await readable(c);
    return c.json(await searchCase(scope, c.req.valid('json')));
  })
  .post(`${one}/related`, doc('Related evidence for one event', relatedEvidenceResponseSchema), json(relatedEvidenceSchema), async (c) => {
    const { scope } = await readable(c);
    return c.json(await relatedEvidence(scope, c.req.valid('json').eventId, c.req.raw.signal));
  })
  .get(`${one}/summaries/internal`, doc('Internal case summary', internalSummarySchema), async (c) => {
    const { input, scope } = await summaryInput(c);
    return c.json(internalSummary(input, await historyHorizon(scope)));
  })
  .get(`${one}/summaries/customer`, doc('Customer-safe case summary', customerSummarySchema), async (c) => {
    const { input, scope } = await summaryInput(c);
    const { customerPolicy } = await supportSettings(scope.projectId);
    // Checked once more after the reads: what is copied to a customer must not outlive the reader's access.
    await openCase(c);
    return c.json(customerSummary(input, customerPolicy));
  })
  .post(`${one}/resolve`, doc('Resolve a support case', caseDetailSchema), json(resolveCaseSchema), async (c) => {
    const { revision, outcome, note, ...sent } = c.req.valid('json');
    const evidenceIds = [...new Set(sent.evidenceIds)];
    const { row: opened } = await openCase(c);
    await requireReadable(scopeOf(c, opened), evidenceIds);
    return c.json(
      await changeCase(c, revision, 'edit', (_tx, row) => {
        requireStatus(row, 'open');
        const held = new Set(row.evidence.map((entry) => entry.eventId));
        if (!evidenceIds.every((id) => held.has(id)))
          throw new ApiError(422, 'validation_error', 'A resolution can only name events that are in the case.');
        return { data: { status: 'resolved' }, history: [{ type: 'resolved', details: { outcome, evidenceIds, ...(note ? { note } : {}) } }] };
      }),
    );
  })
  .post(`${one}/reopen`, doc('Reopen a support case', caseDetailSchema), json(reopenCaseSchema), async (c) => {
    const { revision, note, ...sent } = c.req.valid('json');
    const evidenceIds = [...new Set(sent.evidenceIds)];
    const { row: opened } = await openCase(c);
    await requireReadable(scopeOf(c, opened), evidenceIds);
    return c.json(
      await changeCase(c, revision, 'edit', async (tx, row) => {
        requireStatus(row, 'resolved');
        await addEvidence(
          c,
          tx,
          row,
          evidenceIds.map((eventId) => ({ eventId })),
        );
        return { data: { status: 'open' }, history: [{ type: 'reopened', details: { evidenceIds, note } }] };
      }),
    );
  });
