import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import * as s from '@logbird/contracts';
import { exportApprovalRequired, prisma } from '@logbird/database';
import { type Context, Hono } from 'hono';
import { ZipFile } from 'yazl';
import { openExport } from './data-routes';
import { ApiError } from './errors';
import { requireSession } from './middlewares';
import { owners, requireRole } from './middlewares/require-role';
import { requireActiveWorkspace } from './middlewares/workspace-active';
import { routeDoc } from './openapi';
import { creatorSelect, serializeProject, serializeView } from './serialize';
import type { AppEnv } from './types';
import { chargeQuery } from './usage-metering';

/** Everything the store can hold. Membership is still fixed by each file's receive-time fence. */
const WHOLE_HISTORY = { from: '1900-01-01T00:00:00.000Z', to: '2299-12-31T23:59:59.999Z' };
const MAX_DURATION_MS = 2 * 3_600_000;
/** How long a later file waits for export capacity, or for retention to finish, before the archive fails. */
const CAPACITY_WAIT_MS = 90_000;
const CHUNK_BYTES = 64 * 1024;
const WAITABLE = new Set(['export_busy', 'export_project_busy', 'export_project_unreadable']);

type OpenExport = Awaited<ReturnType<typeof openExport>>;
type Archive = { zip: ZipFile; signal: AbortSignal };

/** One compressor write per row would dominate a large export. */
async function* coalesce(body: ReadableStream<Uint8Array>) {
  let parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    parts.push(chunk);
    size += chunk.byteLength;
    if (size < CHUNK_BYTES) continue;
    yield Buffer.concat(parts);
    parts = [];
    size = 0;
  }
  if (size) yield Buffer.concat(parts);
}

/** Resolves once the file is read to its end, so files are exported one at a time and only as fast as the client reads. */
async function addFile({ zip, signal }: Archive, path: string, content: Readable) {
  signal.addEventListener('abort', () => content.destroy(signal.reason), { once: true });
  if (signal.aborted) content.destroy(signal.reason);
  const read = finished(content, { writable: false });
  zip.addReadStreamLazy(path, (ready) => ready(null, content));
  await read;
}
const addJson = (archive: Archive, path: string, value: unknown) =>
  addFile(archive, path, Readable.from([Buffer.from(`${JSON.stringify(value, null, 2)}\n`)]));

async function addEvents(
  archive: Archive,
  path: string,
  projectId: string | null,
  part: OpenExport,
): Promise<s.WorkspaceExportManifest['eventFiles'][number]> {
  await addFile(archive, path, Readable.from(coalesce(part.body)));
  const file = part.completed();
  if (!file || !part.range) throw new Error('Export ended without a completion record');
  return { path, projectId, exportId: part.exportId, ...file, range: part.range, receivedBefore: part.receivedBefore };
}

async function whenAdmitted(open: () => Promise<OpenExport>, signal: AbortSignal) {
  const deadline = performance.now() + CAPACITY_WAIT_MS;
  for (;;) {
    try {
      return await open();
    } catch (error) {
      const waitMs = error instanceof ApiError && WAITABLE.has(error.code) ? (error.retryAfter ?? 2) * 1000 : Number.POSITIVE_INFINITY;
      if (performance.now() + waitMs > deadline) throw error;
      await sleep(waitMs, undefined, { signal });
    }
  }
}

async function workspaceFile(organizationId: string) {
  const workspace = await prisma.organization.findUniqueOrThrow({
    where: { id: organizationId },
    include: { members: { include: { user: { select: { name: true, email: true } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
  });
  return s.workspaceExportWorkspaceSchema.parse({
    workspace: { ...workspace, createdAt: workspace.createdAt.toISOString() },
    members: workspace.members.map(({ userId, user, role, createdAt }) => ({ userId, ...user, role, joinedAt: createdAt.toISOString() })),
  });
}

async function exportWorkspace(c: Context<AppEnv>) {
  const { organizationId } = await requireRole(c, owners);
  await requireActiveWorkspace(organizationId);
  await chargeQuery(c, organizationId);
  const user = c.get('user');
  const sessionId = c.get('session').id;
  const workspaceExportId = randomUUID();
  const startedAt = new Date().toISOString();
  const stop = new AbortController();
  const expiry = setTimeout(() => stop.abort(new ApiError(503, 'export_lease_expired', 'The workspace export took too long.')), MAX_DURATION_MS);
  expiry.unref();
  const signal = AbortSignal.any([c.req.raw.signal, stop.signal]);

  /** The download outlives the request's own check: a removed owner or a signed-out session ends it. */
  const recheckAccess = async () => {
    try {
      await requireRole(c, owners, organizationId);
      await requireActiveWorkspace(organizationId);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      throw new ApiError(403, 'export_access_revoked', 'You can no longer export this workspace.');
    }
    if (!(await prisma.session.count({ where: { id: sessionId, expiresAt: { gt: new Date() } } })))
      throw new ApiError(403, 'export_access_revoked', 'You can no longer export this workspace.');
  };
  const open = (source: Parameters<typeof openExport>[2]) =>
    openExport(c, { ...WHOLE_HISTORY, format: 'jsonl-evidence' }, source, {
      actor: { type: 'user', id: user.id, name: user.name || user.email },
      leaseUser: user.id,
      scope: null,
      workspaceExportId,
      recheckAccess,
      signal,
    });

  const [organization, projects] = await Promise.all([
    prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true } }),
    prisma.project.findMany({ where: { organizationId }, select: { id: true, name: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
  ]);
  const needApproval = await prisma.project.count({
    where: { organizationId, safeguards: { some: { kind: 'export_approval', releasedAt: null } } },
  });
  // Admitted and recorded before the response starts, so a refusal is still an ordinary JSON error.
  const activity = await open({
    id: `ws:${organizationId}`,
    organizationId,
    name: 'workspace activity',
    target: { type: 'organization', id: organizationId, name: organization.name },
  }).catch((error) => {
    clearTimeout(expiry);
    throw error;
  });

  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  const archive = { zip, signal };
  async function write() {
    const eventFiles = [await addEvents(archive, 'activity.jsonl', null, activity)];
    const excludedProjects: s.WorkspaceExportManifest['excludedProjects'] = [];
    await addJson(archive, 'workspace.json', await workspaceFile(organizationId));
    for (const { id, name } of projects) {
      await recheckAccess();
      const project = await prisma.project.findFirst({
        where: { id, organizationId },
        include: { views: { include: creatorSelect, orderBy: { createdAt: 'asc' } } },
      });
      if (!project) {
        excludedProjects.push({ id, name, reason: 'deleted' });
        continue;
      }
      const folder = `projects/${project.slug}`;
      await addJson(
        archive,
        `${folder}/project.json`,
        s.workspaceExportProjectSchema.parse({ project: serializeProject(project), savedViews: project.views.map(serializeView) }),
      );
      try {
        // Admission refuses it as well, under the project lock. Asking first leaves no failed export for a known rule.
        if (await exportApprovalRequired(id)) throw new ApiError(403, 'export_approval_required', 'Export approval is required.');
        eventFiles.push(await addEvents(archive, `${folder}/events.jsonl`, id, await whenAdmitted(() => open(project), signal)));
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'export_approval_required')) throw error;
        excludedProjects.push({ id, name, reason: 'export_approval_required' });
      }
    }
    await recheckAccess();
    await addJson(
      archive,
      'manifest.json',
      s.workspaceExportManifestSchema.parse({
        v: s.WORKSPACE_EXPORT_VERSION,
        workspaceExportId,
        workspaceId: organizationId,
        requestedBy: { id: user.id, name: user.name || user.email },
        startedAt,
        finishedAt: new Date().toISOString(),
        eventFiles,
        excludedProjects,
        omitted: s.WORKSPACE_EXPORT_OMITS,
      }),
    );
    zip.end();
  }
  // yazl reports a failed entry here too; `write` already sees the same error.
  zip.on('error', (error) => output.destroy(error as Error));
  output.once('close', () => {
    clearTimeout(expiry);
    stop.abort();
  });
  write().catch((error) => {
    if (!signal.aborted)
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'workspace_export.failed',
          workspaceExportId,
          code: error instanceof ApiError ? error.code : 'export_error',
        }),
      );
    output.destroy(error);
  });
  c.header(s.EXPORT_ID_HEADER, workspaceExportId);
  c.header(s.WORKSPACE_EXPORT_EXCLUDED_HEADER, String(needApproval));
  c.header('Content-Type', 'application/zip');
  c.header('Content-Disposition', `attachment; filename="logbird-workspace-${workspaceExportId}.zip"`);
  c.header('Cache-Control', 'no-store');
  return c.body(Readable.toWeb(output) as ReadableStream<Uint8Array>);
}

export const workspaceExportRoutes = new Hono<AppEnv>().use('/workspace/export', requireSession).get(
  '/workspace/export',
  routeDoc('Export workspace data', {
    description:
      'Owners only. Streams one ZIP: workspace.json (settings and members), activity.jsonl, and per project its settings, saved views and every stored event with its original payload. manifest.json comes last: an archive without it is incomplete. Projects that require export approval are left out and listed there. API keys, sessions and webhook secrets are never included. Each events file is recorded in workspace activity as its own export. See docs/workspace-export.md.',
    responses: {
      200: {
        description: 'ZIP archive',
        headers: {
          [s.EXPORT_ID_HEADER]: { description: 'Id of this workspace export.', schema: { type: 'string', format: 'uuid' } },
          [s.WORKSPACE_EXPORT_EXCLUDED_HEADER]: {
            description: 'Projects left out because they require export approval.',
            schema: { type: 'integer' },
          },
        },
        content: { 'application/zip': { schema: { type: 'string', format: 'binary' } } },
      },
      403: { description: 'Workspace owner access required.' },
      429: { description: 'Export capacity is in use, or the monthly query limit is reached.' },
      503: { description: 'The export could not be admitted or recorded. Retry it.' },
    },
  }),
  async (c) => {
    if (c.req.method !== 'HEAD') return exportWorkspace(c);
    c.header('Allow', 'GET');
    return c.body(null, 405);
  },
);
