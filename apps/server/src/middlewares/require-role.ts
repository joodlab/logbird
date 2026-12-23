import { workspaceAdminRoles as admins, hasWorkspaceRole, prisma } from '@logbird/database';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { ApiError } from '../errors';
import type { AppEnv } from '../types';
import { projectAccess } from './require-project-access';
import { requireSession } from './require-session';
import { requireActiveWorkspace } from './workspace-active';

const all = ['owner', 'admin', 'member'] as const;
export const owners = ['owner'] as const;

export { hasAdminRole } from '@logbird/database';
// All console mutations must be listed here, including self-only session endpoints.
export const mutationPermissions = [
  { method: 'POST', path: /^\/api\/session\/sign-out$/, roles: all, self: true },
  { method: 'POST', path: /^\/api\/sessions\/revoke(?:-all|-others)?$/, roles: all, self: true },
  { method: 'POST', path: /^\/api\/account\/deletion(?:\/code)?$/, roles: all, self: true },
  { method: 'PATCH', path: /^\/api\/workspace$/, roles: admins },
  // Also the retry of an unfinished deletion, so it must work while the workspace is closed.
  { method: 'POST', path: /^\/api\/workspace\/deletion$/, roles: owners, whileDeleting: true },
  { method: 'POST', path: /^\/api\/projects$/, roles: admins },
  { method: 'PATCH', path: /^\/api\/projects\/[^/]+$/, roles: admins },
  { method: 'DELETE', path: /^\/api\/projects\/[^/]+$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/webhooks$/, roles: admins },
  { method: 'PATCH', path: /^\/api\/projects\/[^/]+\/webhooks\/[^/]+$/, roles: admins },
  { method: 'DELETE', path: /^\/api\/projects\/[^/]+\/webhooks\/[^/]+$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/webhooks\/[^/]+\/rotate-secret$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/webhooks\/[^/]+\/test$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/webhooks\/[^/]+\/deliveries\/[^/]+\/resend$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/alerts$/, roles: admins },
  { method: 'PATCH', path: /^\/api\/projects\/[^/]+\/alerts\/[^/]+$/, roles: admins },
  { method: 'DELETE', path: /^\/api\/projects\/[^/]+\/alerts\/[^/]+$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/alerts\/[^/]+\/test$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/alerts\/[^/]+\/acknowledge$/, roles: all },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/keys$/, roles: admins },
  { method: 'DELETE', path: /^\/api\/projects\/[^/]+\/keys\/[^/]+$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/keys\/[^/]+\/roll$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/views$/, roles: all },
  { method: 'DELETE', path: /^\/api\/projects\/[^/]+\/views\/[^/]+$/, roles: all },
  { method: 'PATCH', path: /^\/api\/projects\/[^/]+\/support\/settings$/, roles: admins },
  // Which case a member may read or change is decided per case (case-access.ts).
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/support\/lookup$/, roles: all },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/cases(?:\/list)?$/, roles: all },
  { method: 'PATCH', path: /^\/api\/projects\/[^/]+\/cases\/[^/]+$/, roles: all },
  { method: 'PUT', path: /^\/api\/projects\/[^/]+\/cases\/[^/]+\/grants$/, roles: all },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/cases\/[^/]+\/(?:evidence|search|related|resolve|reopen)$/, roles: all },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/sample-data$/, roles: admins },
  { method: 'DELETE', path: /^\/api\/projects\/[^/]+\/sample-data$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/test-event$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/safeguards$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/safeguards\/[^/]+\/release-request$/, roles: owners },
  { method: 'DELETE', path: /^\/api\/projects\/[^/]+\/safeguards\/[^/]+\/release-request$/, roles: owners },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/safeguards\/[^/]+\/release$/, roles: owners },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/evidence-requests$/, roles: all },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/evidence-requests\/[^/]+\/(?:approve|reject)$/, roles: admins },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/evidence-requests\/[^/]+\/cancel$/, roles: all },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/evidence-schedules$/, roles: admins },
  { method: 'DELETE', path: /^\/api\/projects\/[^/]+\/evidence-schedules\/[^/]+$/, roles: admins },
  { method: 'POST', path: /^\/api\/workspace\/invite-links$/, roles: admins },
  { method: 'DELETE', path: /^\/api\/workspace\/invite-links\/[^/]+$/, roles: admins },
] as const;

const forbidden = (roles: readonly string[] = admins) =>
  new ApiError(403, 'forbidden', roles.includes('admin') ? 'Workspace owner or admin access required.' : 'Workspace owner access required.');

export async function requireRole(c: Context<AppEnv>, roles: readonly string[] = admins, organizationId = c.get('activeOrganizationId')) {
  const member = organizationId ? await prisma.member.findFirst({ where: { organizationId, userId: c.get('user').id } }) : null;
  if (!member || !hasWorkspaceRole(member.role, roles)) throw forbidden(roles);
  return member;
}

/** A malformed escape (`%E0%A4%A`) is a project that does not exist: the same 404, never a 500. */
function decodedProjectId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ApiError(404, 'not_found', 'Project not found.');
  }
}

export const authorizeMutation = createMiddleware<AppEnv>(async (c, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next();
  // This endpoint consumes a bearer invitation, with its own domain/expiry/use checks.
  if (c.req.method === 'POST' && /^\/api\/invite-links\/[^/]+\/accept$/.test(c.req.path)) return next();
  return requireSession(c, async () => {
    const permission = mutationPermissions.find((p) => p.method === c.req.method && p.path.test(c.req.path));
    if (!permission) throw forbidden();
    const projectId = c.req.path.match(/^\/api\/projects\/([^/]+)/)?.[1];
    let organizationId = c.get('activeOrganizationId');
    if (projectId) {
      // The same check as requireProjectAccess (404, or 409 for a member of the workspace that owns it); then the role.
      organizationId = (await projectAccess(c, decodedProjectId(projectId))).project.organizationId;
    }
    if (!('self' in permission && permission.self)) {
      const member = await requireRole(c, permission.roles, organizationId);
      if (!('whileDeleting' in permission)) await requireActiveWorkspace(member.organizationId);
    }
    await next();
  });
});
