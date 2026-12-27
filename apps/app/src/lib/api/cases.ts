import type {
  CaseDetail,
  CaseSearch,
  CreateCase,
  ListCases,
  ReopenCase,
  ResolveCase,
  ShareCase,
  SupportLookup,
  UpdateCase,
  UpdateCaseEvidence,
  UpdateSupportSettings,
} from '@logbird/contracts';
import { infiniteQueryOptions, queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import { keepPreviousInProject, keys, shouldRetry } from './queries';

/** Data hooks for support cases. Every key starts with the project, so leaving a project or workspace clears its cases with the rest. */
const caseKeys = {
  all: (projectId: string) => [...keys.project(projectId), 'cases'] as const,
  one: (projectId: string, caseId: string) => [...keys.project(projectId), 'cases', 'one', caseId] as const,
};

export const casesQuery = (projectId: string, filter: Omit<ListCases, 'cursor'> = {}) =>
  infiniteQueryOptions({
    queryKey: [...caseKeys.all(projectId), 'list', filter] as const,
    queryFn: ({ pageParam, signal }) => api.cases.list(projectId, { ...filter, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousInProject(projectId),
    retry: shouldRetry,
  });

export const caseQuery = (projectId: string, caseId: string) =>
  queryOptions({
    queryKey: caseKeys.one(projectId, caseId),
    queryFn: ({ signal }) => api.cases.get(projectId, caseId, signal),
    retry: shouldRetry,
  });

/** Send the first page's `range` with every later page: `getNextPageParam` keeps it. */
export const caseSearchQuery = (projectId: string, caseId: string, input: Omit<CaseSearch, 'cursor'>) =>
  infiniteQueryOptions({
    queryKey: [...caseKeys.one(projectId, caseId), 'search', input] as const,
    queryFn: ({ pageParam, signal }) => api.cases.search(projectId, caseId, { ...input, ...pageParam }, signal),
    initialPageParam: {} as { cursor?: string; from?: string; to?: string },
    getNextPageParam: (last) => (last.nextCursor ? { ...last.range, cursor: last.nextCursor } : undefined),
    retry: shouldRetry,
  });

export const caseRelatedQuery = (projectId: string, caseId: string, eventId: string) =>
  queryOptions({
    queryKey: [...caseKeys.one(projectId, caseId), 'related', eventId] as const,
    queryFn: ({ signal }) => api.cases.related(projectId, caseId, eventId, signal),
    retry: shouldRetry,
  });

/** A summary is only true when it is read: never show a cached one as current. */
const fresh = { staleTime: 0, gcTime: 0, retry: shouldRetry } as const;
export const internalSummaryQuery = (projectId: string, caseId: string) =>
  queryOptions({
    ...fresh,
    queryKey: [...caseKeys.one(projectId, caseId), 'summary', 'internal'] as const,
    queryFn: ({ signal }) => api.cases.internalSummary(projectId, caseId, signal),
  });
export const customerSummaryQuery = (projectId: string, caseId: string) =>
  queryOptions({
    ...fresh,
    queryKey: [...caseKeys.one(projectId, caseId), 'summary', 'customer'] as const,
    queryFn: ({ signal }) => api.cases.customerSummary(projectId, caseId, signal),
  });

export const supportSettingsQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...keys.project(projectId), 'support-settings'] as const,
    queryFn: ({ signal }) => api.cases.settings(projectId, signal),
    retry: shouldRetry,
  });

/** A lookup holds a customer reference, so it is a mutation: it is not kept in the query cache. */
export const useSupportLookup = (projectId: string) =>
  useMutation({ mutationFn: (input: SupportLookup) => api.cases.lookup(projectId, input), gcTime: 0 });

/**
 * One change to a case. The caller leaves `revision` out: the last loaded one is sent, and 409 `case_changed` means
 * someone else was first. Either way the case is read again, so the next attempt starts from what is true now.
 */
type WithoutRevision<T> = Omit<T, 'revision'>;
export type CaseChangeInput =
  | ({ kind: 'update' } & WithoutRevision<UpdateCase>)
  | ({ kind: 'share' } & WithoutRevision<ShareCase>)
  | ({ kind: 'evidence' } & WithoutRevision<UpdateCaseEvidence>)
  | ({ kind: 'resolve' } & WithoutRevision<ResolveCase>)
  | ({ kind: 'reopen' } & WithoutRevision<ReopenCase>);

export function caseAccessChanges(
  current: Pick<CaseDetail, 'assignee' | 'visibility' | 'grants'>,
  next: Pick<CaseDetail, 'visibility' | 'grants'> & { assigneeMemberId: string | null },
): CaseChangeInput[] {
  const changes: CaseChangeInput[] = [];
  // Only the current assignee, creator or an admin can share. Reassignment can end that access.
  if (
    next.grants.length !== current.grants.length ||
    next.grants.some(({ memberId, access }, i) => {
      const before = current.grants[i];
      return before?.memberId !== memberId || before.access !== access;
    })
  ) {
    changes.push({ kind: 'share', grants: next.grants.map(({ memberId, access }) => ({ memberId, access })) });
  }
  const reassign = next.assigneeMemberId !== (current.assignee?.memberId ?? null);
  const visibilityChanged = next.visibility !== current.visibility;
  if (reassign || visibilityChanged) {
    changes.push({
      kind: 'update',
      ...(reassign && { assigneeMemberId: next.assigneeMemberId }),
      ...(visibilityChanged && { visibility: next.visibility }),
    });
  }
  return changes;
}

export function sendCaseChange(projectId: string, { id, revision }: Pick<CaseDetail, 'id' | 'revision'>, change: CaseChangeInput) {
  switch (change.kind) {
    case 'update': {
      const { kind: _, ...body } = change;
      return api.cases.update(projectId, id, { ...body, revision });
    }
    case 'share':
      return api.cases.share(projectId, id, { grants: change.grants, revision });
    case 'evidence':
      return api.cases.evidence(projectId, id, { set: change.set, remove: change.remove, revision });
    case 'resolve':
      return api.cases.resolve(projectId, id, { outcome: change.outcome, evidenceIds: change.evidenceIds, note: change.note, revision });
    case 'reopen':
      return api.cases.reopen(projectId, id, { note: change.note, evidenceIds: change.evidenceIds, revision });
  }
}

/**
 * Several changes in a row, each sent with the revision the one before it returned. It stops at the first that fails;
 * the ones before it stay saved.
 */
export async function sendCaseChanges(projectId: string, current: Pick<CaseDetail, 'id' | 'revision'>, changes: readonly CaseChangeInput[]) {
  let latest = current;
  for (const change of changes) latest = await sendCaseChange(projectId, latest, change);
  return latest;
}

export function useCaseChange(projectId: string, current: Pick<CaseDetail, 'id' | 'revision'>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (changes: readonly CaseChangeInput[]) => sendCaseChanges(projectId, current, changes),
    onSettled: () => queryClient.invalidateQueries({ queryKey: caseKeys.all(projectId) }),
  });
}

export function useOpenCase(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateCase) => api.cases.create(projectId, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: caseKeys.all(projectId) }),
  });
}

export function useUpdateSupportSettings(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateSupportSettings) => api.cases.updateSettings(projectId, input),
    onSuccess: (settings) => {
      queryClient.setQueryData(supportSettingsQuery(projectId).queryKey, settings);
      // A ticket link and every customer summary are built from these settings.
      return queryClient.invalidateQueries({ queryKey: caseKeys.all(projectId) });
    },
  });
}
