import {
  CASE_LIMITS,
  type CaseDetail,
  type CaseSummary,
  caseDetailSchema,
  casePath,
  caseSummarySchema,
  supportSettingsSchema,
  type SupportSettings,
  ticketUrl,
} from '@logbird/contracts';
import { Prisma, prisma } from '@logbird/database';
import type { Context } from 'hono';
import { env } from './env';
import { ApiError } from './errors';
import { audit } from './ingest';
import { hasAdminRole } from './middlewares/require-role';
import type { AppEnv } from './types';

type Db = Prisma.TransactionClient;
type Member = { id: string; role: string };
type HistoryType = CaseDetail['history'][number]['type'];

const person = { select: { id: true, name: true, email: true } } as const;
const member = { select: { id: true, user: person } } as const;
const summaryInclude = { assigneeMember: member } as const;
const detailInclude = {
  ...summaryInclude,
  createdBy: person,
  grants: { include: { member } },
  evidence: { include: { addedBy: person }, orderBy: [{ addedAt: 'asc' }, { eventId: 'asc' }] },
  history: { include: { actor: person }, orderBy: { id: 'asc' } },
} as const satisfies Prisma.InvestigationCaseInclude;
type SummaryRow = Prisma.InvestigationCaseGetPayload<{ include: typeof summaryInclude }>;
export type CaseRow = Prisma.InvestigationCaseGetPayload<{ include: { grants: true; evidence: true } }>;

const notFound = () => new ApiError(404, 'not_found', 'Case not found.');

/** The membership as it is now. A removed member has none, and joining again gives a new id that no old grant names. */
export async function currentMember(c: Context<AppEnv>, db: Db = prisma): Promise<Member> {
  const found = await db.member.findFirst({
    where: { organizationId: c.get('project').organizationId, userId: c.get('user').id },
    select: { id: true, role: true },
  });
  if (!found) throw new ApiError(404, 'not_found', 'Project not found.');
  return found;
}

/**
 * Who may open a case: workspace owners and admins, the person who opened it, its assignee, the people it is shared
 * with, and every member once it is set to `project`. `manage` decides who else gets in, so an `edit` grant never has it.
 */
function caseAccess(row: Omit<CaseRow, 'evidence'>, who: Member) {
  const manage = hasAdminRole(who.role) || row.creatorMemberId === who.id || row.assigneeMemberId === who.id;
  const grant = row.grants.find((entry) => entry.memberId === who.id)?.access;
  return { view: manage || grant !== undefined || row.visibility === 'project', edit: manage || grant === 'edit', manage };
}
/** The same rule as a filter, so a list never shows a case that would not open. */
export const visibleTo = (who: Member): Prisma.InvestigationCaseWhereInput =>
  hasAdminRole(who.role)
    ? {}
    : {
        OR: [{ visibility: 'project' }, { creatorMemberId: who.id }, { assigneeMemberId: who.id }, { grants: { some: { memberId: who.id } } }],
      };

/** A case the caller may not open answers exactly like one that does not exist. */
function requireAccess(row: Omit<CaseRow, 'evidence'>, who: Member) {
  const access = caseAccess(row, who);
  if (!access.view) throw notFound();
  return access;
}
/** What a read or a change needs of a case. One query at a time, because a transaction has a single connection. */
export async function openCase(c: Context<AppEnv>, db: Db = prisma): Promise<{ row: CaseRow; access: ReturnType<typeof caseAccess> }> {
  const who = await currentMember(c, db);
  const row = await db.investigationCase.findFirst({
    where: { id: c.req.param('caseId'), projectId: c.get('project').id },
    include: { grants: true },
  });
  if (!row) throw notFound();
  const access = requireAccess(row, who);
  const evidence = await db.caseEvidence.findMany({ where: { caseId: row.id }, orderBy: [{ addedAt: 'asc' }, { eventId: 'asc' }] });
  return { row: { ...row, evidence }, access };
}

/** One change to a case: the fields to write and what the history says about it. */
export interface CaseChange {
  data?: Prisma.InvestigationCaseUncheckedUpdateInput;
  history: { type: HistoryType; details?: Prisma.InputJsonObject }[];
  /** What the workspace activity log adds. Every member reads that log: ids of members only, never case content. */
  metadata?: Prisma.InputJsonObject;
}

/**
 * Applies one change under a lock on the case. Membership, role, grants and revision are read again inside the lock,
 * so a permission that ended a moment ago, or a change someone else just made, stops this one.
 */
export async function changeCase(
  c: Context<AppEnv>,
  revision: number,
  need: 'edit' | 'manage',
  apply: (tx: Db, row: CaseRow) => CaseChange | Promise<CaseChange>,
): Promise<CaseDetail> {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "InvestigationCase" WHERE "id"=${c.req.param('caseId')} FOR UPDATE`;
    const { row, access } = await openCase(c, tx);
    if (!access[need]) throw new ApiError(403, 'forbidden', 'You can open this case but not make this change.');
    if (row.revision !== revision) throw new ApiError(409, 'case_changed', 'This case has changed since you opened it. Load it again.');
    const change = await apply(tx, row);
    await tx.investigationCase.update({ where: { id: row.id }, data: { ...change.data, revision: { increment: 1 } } });
    for (const entry of change.history) {
      await tx.caseHistory.create({ data: { caseId: row.id, type: entry.type, actorId: c.get('user').id, details: entry.details ?? {} } });
      await auditCase(c, entry.type, row.id, tx, change.metadata);
    }
  });
  // Handing a case over can end the caller's own access. The change is saved, so it still gets its answer, once.
  return caseDetail(c, c.req.param('caseId'), { afterOwnChange: true });
}
export const auditCase = (c: Context<AppEnv>, type: HistoryType, caseId: string, tx: Db, metadata?: Prisma.InputJsonObject) =>
  audit(c, `case.${type}`, { type: 'case', id: caseId }, undefined, { metadata: { projectId: c.get('project').id, ...metadata } }, tx);

export function requireStatus(row: CaseRow, status: 'open' | 'resolved') {
  if (row.status !== status)
    throw new ApiError(
      409,
      status === 'open' ? 'case_resolved' : 'case_open',
      status === 'open' ? 'This case is resolved. Reopen it first.' : 'This case is open.',
    );
}

/** Adds events to a case, up to its limit. The caller has already read them inside the case. */
export async function addEvidence(
  c: Context<AppEnv>,
  tx: Db,
  row: CaseRow,
  entries: readonly { eventId: string; forCustomer?: boolean }[],
  removed: readonly string[] = [],
) {
  const kept = new Set(row.evidence.map((entry) => entry.eventId).filter((id) => !removed.includes(id)));
  for (const { eventId } of entries) kept.add(eventId);
  if (kept.size > CASE_LIMITS.evidence) throw new ApiError(422, 'validation_error', `A case holds at most ${CASE_LIMITS.evidence} events.`);
  for (const { eventId, forCustomer } of entries)
    await tx.caseEvidence.upsert({
      where: { caseId_eventId: { caseId: row.id, eventId } },
      create: { caseId: row.id, eventId, forCustomer: forCustomer ?? false, addedById: c.get('user').id },
      update: forCustomer === undefined ? {} : { forCustomer },
    });
}

/** Members of this project's workspace, by id. Anyone else is refused before they are named on a case. */
export async function workspaceMembers(c: Context<AppEnv>, tx: Db, ids: readonly string[]) {
  const found = await tx.member.findMany({ where: { id: { in: [...ids] }, organizationId: c.get('project').organizationId }, ...member });
  if (found.length !== ids.length) throw new ApiError(422, 'validation_error', 'Everyone named must be a member of this workspace.');
  return new Map(found.map((entry) => [entry.id, memberRef(entry)]));
}

export async function supportSettings(projectId: string): Promise<SupportSettings> {
  const stored = await prisma.supportSettings.findUnique({ where: { projectId } });
  // Settings that no longer parse allow nothing.
  const parsed = supportSettingsSchema.safeParse(stored && { ticketUrlTemplate: stored.ticketUrlTemplate, customerPolicy: stored.customerPolicy });
  return parsed.success ? parsed.data : { ticketUrlTemplate: null, customerPolicy: { actions: [] } };
}

const displayed = (user: { id: string; name: string; email: string } | null) => user && { id: user.id, name: user.name || user.email };
const memberRef = (entry: { id: string; user: { name: string; email: string } }) => ({
  memberId: entry.id,
  name: entry.user.name || entry.user.email,
});
const summaryFields = (row: SummaryRow) => ({
  id: row.id,
  title: row.title,
  status: row.status,
  tenantId: row.tenantId,
  environment: row.environment,
  record: row.recordType === null ? null : { type: row.recordType, id: row.recordId },
  ticketRef: row.ticketRef,
  visibility: row.visibility,
  assignee: row.assigneeMember && memberRef(row.assigneeMember),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export async function listCases(where: Prisma.InvestigationCaseWhereInput, limit: number, cursor?: string) {
  const rows = await prisma.investigationCase.findMany({
    where,
    include: summaryInclude,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  const data: CaseSummary[] = rows.slice(0, limit).map((row) => caseSummarySchema.parse(summaryFields(row)));
  return { data, nextCursor: rows.length > limit ? (data.at(-1)?.id ?? null) : null };
}

export async function caseDetail(c: Context<AppEnv>, caseId = c.req.param('caseId'), { afterOwnChange = false } = {}): Promise<CaseDetail> {
  const who = await currentMember(c);
  const row = await prisma.investigationCase.findFirst({ where: { id: caseId ?? '', projectId: c.get('project').id }, include: detailInclude });
  if (!row) throw notFound();
  const access = afterOwnChange ? caseAccess(row, who) : requireAccess(row, who);
  const { ticketUrlTemplate } = await supportSettings(row.projectId);
  return caseDetailSchema.parse({
    ...summaryFields(row),
    revision: row.revision,
    url: `${env.APP_URL}${casePath(row.projectId, row.id)}`,
    ticketUrl: ticketUrl(ticketUrlTemplate, row.ticketRef),
    question: row.question,
    createdBy: displayed(row.createdBy),
    evidence: row.evidence.map((entry) => ({
      eventId: entry.eventId,
      forCustomer: entry.forCustomer,
      addedAt: entry.addedAt.toISOString(),
      addedBy: displayed(entry.addedBy),
    })),
    grants: row.grants.map((grant) => ({ ...memberRef(grant.member), access: grant.access })),
    history: row.history.map((entry) => ({
      ...(entry.details as Prisma.JsonObject),
      id: String(entry.id),
      type: entry.type,
      at: entry.at.toISOString(),
      by: displayed(entry.actor),
    })),
    permissions: { edit: access.edit, manage: access.manage },
  });
}
