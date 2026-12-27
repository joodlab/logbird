import {
  type AccountDeletionPreview,
  accountDeletionCodeResponseSchema,
  accountDeletionPreviewSchema,
  deleteAccountResponseSchema,
  routes,
  type Safeguard,
  type SafeguardKind,
  safeguardListResponseSchema,
  safeguardSchema,
  type WorkspaceDeletion,
  workspaceDeletionSchema,
} from '@logbird/contracts';
import { queryOptions } from '@tanstack/react-query';
import { pathFor, request } from './client';
import { ApiRequestError } from './errors';
import { keys, shouldRetry } from './queries';

export const lifecycleApi = {
  safeguards: (projectId: string, signal?: AbortSignal) =>
    request(safeguardListResponseSchema, 'GET', pathFor(routes.safeguards.list.path, { projectId }), { signal }).then((r) => r.data),
  placeSafeguard: (projectId: string, body: { kind: SafeguardKind; reason: string }) =>
    request(safeguardSchema, 'POST', pathFor(routes.safeguards.create.path, { projectId }), { body }),
  /** Releasing takes two owners: one requests, another confirms. */
  changeRelease: (projectId: string, safeguardId: string, step: ReleaseStep) => {
    const route = { request: routes.safeguards.requestRelease, withdraw: routes.safeguards.withdrawRelease, confirm: routes.safeguards.release }[
      step
    ];
    return request(safeguardSchema, route.method, pathFor(route.path, { projectId, safeguardId }));
  },
  workspaceDeletion: (id?: string, signal?: AbortSignal) =>
    request(workspaceDeletionSchema, 'GET', routes.workspaceDeletion.status.path, { query: { id }, signal }),
  /** Sending it again for an unfinished deletion retries it. */
  deleteWorkspace: (confirm: string) => request(workspaceDeletionSchema, 'POST', routes.workspaceDeletion.request.path, { body: { confirm } }),
  accountDeletion: (signal?: AbortSignal): Promise<AccountDeletionPreview> =>
    request(accountDeletionPreviewSchema, 'GET', routes.accountDeletion.preview.path, { signal }),
  sendAccountCode: () => request(accountDeletionCodeResponseSchema, 'POST', routes.accountDeletion.sendCode.path),
  deleteAccount: (body: { confirm: string; code: string }) =>
    request(deleteAccountResponseSchema, 'POST', routes.accountDeletion.confirm.path, { body }),
};

export type ReleaseStep = 'request' | 'withdraw' | 'confirm';

export const safeguardsQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...keys.project(projectId), 'safeguards'] as const,
    queryFn: ({ signal }) => lifecycleApi.safeguards(projectId, signal),
    retry: shouldRetry,
  });

export const activeSafeguards = (list: readonly Safeguard[] | undefined) => list?.filter((s) => s.releasedAt === null) ?? [];
/** The active safeguards that stop events from being deleted early: a retention lock or a retention pause. */
export const deletionHolds = (list: readonly Safeguard[] | undefined) => activeSafeguards(list).filter((s) => s.kind !== 'export_approval');

export const workspaceDeletionKey = (workspaceId: string) => ['workspace-deletion', workspaceId] as const;

/**
 * An unfinished workspace deletion, for the workspace's owners. When it completes, the workspace and its memberships are
 * gone, so the workspace route refuses; whoever asked for the deletion can still read it by id.
 */
export async function readWorkspaceDeletion(knownId: string | undefined, signal?: AbortSignal): Promise<WorkspaceDeletion> {
  try {
    return await lifecycleApi.workspaceDeletion(undefined, signal);
  } catch (error) {
    if (knownId && error instanceof ApiRequestError && (error.status === 403 || error.status === 404))
      return lifecycleApi.workspaceDeletion(knownId, signal);
    throw error;
  }
}

export const accountDeletionQuery = (userId: string) =>
  queryOptions({
    queryKey: ['account-deletion', userId] as const,
    queryFn: ({ signal }) => lifecycleApi.accountDeletion(signal),
    staleTime: 0,
    retry: shouldRetry,
  });
