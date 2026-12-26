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
import type { z } from 'zod';
import { ApiRequestError, timeoutError, toApiError } from './errors';
import { keys, shouldRetry } from './queries';

const DEADLINE_MS = 30_000;

/** One console API call for the lifecycle and usage screens, with the console's error type and deadline. */
export async function send<S extends z.ZodType>(
  schema: S,
  method: string,
  path: string,
  { body, signal }: { body?: unknown; signal?: AbortSignal } = {},
): Promise<z.output<S>> {
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  try {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw await toApiError(response);
    return schema.parse(await response.json());
  } catch (error) {
    if (deadline.aborted && !signal?.aborted) throw timeoutError();
    throw error;
  }
}

const fill = (path: string, params: Record<string, string>) => path.replace(/:(\w+)/g, (_, key: string) => encodeURIComponent(params[key] ?? ''));

export const lifecycleApi = {
  safeguards: (projectId: string, signal?: AbortSignal) =>
    send(safeguardListResponseSchema, 'GET', fill(routes.safeguards.list.path, { projectId }), { signal }).then((r) => r.data),
  placeSafeguard: (projectId: string, body: { kind: SafeguardKind; reason: string }) =>
    send(safeguardSchema, 'POST', fill(routes.safeguards.create.path, { projectId }), { body }),
  /** Releasing takes two owners: one requests, another confirms. */
  changeRelease: (projectId: string, safeguardId: string, step: ReleaseStep) => {
    const route = { request: routes.safeguards.requestRelease, withdraw: routes.safeguards.withdrawRelease, confirm: routes.safeguards.release }[
      step
    ];
    return send(safeguardSchema, route.method, fill(route.path, { projectId, safeguardId }));
  },
  workspaceDeletion: (id?: string, signal?: AbortSignal) =>
    send(workspaceDeletionSchema, 'GET', `${routes.workspaceDeletion.status.path}${id ? `?id=${encodeURIComponent(id)}` : ''}`, { signal }),
  /** Sending it again for an unfinished deletion retries it. */
  deleteWorkspace: (confirm: string) => send(workspaceDeletionSchema, 'POST', routes.workspaceDeletion.request.path, { body: { confirm } }),
  accountDeletion: (signal?: AbortSignal): Promise<AccountDeletionPreview> =>
    send(accountDeletionPreviewSchema, 'GET', routes.accountDeletion.preview.path, { signal }),
  sendAccountCode: () => send(accountDeletionCodeResponseSchema, 'POST', routes.accountDeletion.sendCode.path),
  deleteAccount: (body: { confirm: string; code: string }) =>
    send(deleteAccountResponseSchema, 'POST', routes.accountDeletion.confirm.path, { body }),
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
