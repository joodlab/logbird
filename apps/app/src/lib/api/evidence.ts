import {
  type EvidenceRequest,
  EXPORT_ID_HEADER,
  type ExportFormat,
  evidenceRequestListResponseSchema,
  evidenceRequestSchema,
  evidenceScheduleListResponseSchema,
  evidenceScheduleSchema,
  exportManifestResponseSchema,
  routes,
} from '@logbird/contracts';
import { queryOptions } from '@tanstack/react-query';
import { z } from 'zod';
import { pathFor, request } from './client';
import { ApiRequestError, toApiError } from './errors';
import { keys, shouldRetry } from './queries';

/**
 * Evidence requests (exports a second person approves) and the schedules that open them. Safeguards, the export
 * approval rule among them, are in ./lifecycle.ts.
 */

interface NewEvidenceRequest {
  format: ExportFormat;
  from: string;
  to: string;
  q: string;
  reason: string;
}
interface NewEvidenceSchedule {
  cadence: 'daily' | 'weekly' | 'monthly';
  format: ExportFormat;
  q: string;
  reason: string;
}

export const evidenceApi = {
  requests: {
    list: (projectId: string, signal?: AbortSignal) =>
      request(evidenceRequestListResponseSchema, 'GET', pathFor(routes.evidenceRequests.list.path, { projectId }), { signal }).then((r) => r.data),
    create: (projectId: string, body: NewEvidenceRequest) =>
      request(evidenceRequestSchema, 'POST', pathFor(routes.evidenceRequests.create.path, { projectId }), { body }),
    decide: (projectId: string, requestId: string, decision: 'approve' | 'reject', note: string) =>
      request(evidenceRequestSchema, 'POST', pathFor(routes.evidenceRequests[decision].path, { projectId, requestId }), {
        body: note.trim() ? { note: note.trim() } : {},
      }),
    cancel: (projectId: string, requestId: string) =>
      request(evidenceRequestSchema, 'POST', pathFor(routes.evidenceRequests.cancel.path, { projectId, requestId })),
  },
  schedules: {
    list: (projectId: string, signal?: AbortSignal) =>
      request(evidenceScheduleListResponseSchema, 'GET', pathFor(routes.evidenceSchedules.list.path, { projectId }), { signal }).then((r) => r.data),
    create: (projectId: string, body: NewEvidenceSchedule) =>
      request(evidenceScheduleSchema, 'POST', pathFor(routes.evidenceSchedules.create.path, { projectId }), { body }),
    remove: (projectId: string, scheduleId: string) =>
      request(z.object({ ok: z.literal(true) }), 'DELETE', pathFor(routes.evidenceSchedules.remove.path, { projectId, scheduleId })),
  },
  manifest: (exportId: string) => request(exportManifestResponseSchema, 'GET', pathFor(routes.exportManifest.path, { exportId })),
};

export const evidenceKeys = {
  all: (projectId: string) => [...keys.project(projectId), 'evidence'] as const,
};
export const evidenceRequestsQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...evidenceKeys.all(projectId), 'requests'] as const,
    queryFn: ({ signal }) => evidenceApi.requests.list(projectId, signal),
    retry: shouldRetry,
  });
export const evidenceSchedulesQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...evidenceKeys.all(projectId), 'schedules'] as const,
    queryFn: ({ signal }) => evidenceApi.schedules.list(projectId, signal),
    retry: shouldRetry,
  });

/** Who is looking: the server decides again on every request, this only keeps impossible buttons off the page. */
export interface Viewer {
  userId: string;
  isAdmin: boolean;
}

/**
 * What the viewer can do with a request now. Someone other than the requester decides it, only the requester downloads
 * it, and the requester or an owner or admin cancels it.
 */
export function requestActions(entry: Pick<EvidenceRequest, 'status' | 'requestedBy'>, viewer: Viewer) {
  const own = entry.requestedBy.id === viewer.userId;
  const open = entry.status === 'pending' || entry.status === 'approved';
  return {
    decide: entry.status === 'pending' && viewer.isAdmin && !own,
    download: entry.status === 'approved' && own,
    cancel: open && (own || viewer.isAdmin),
  };
}

export const exportFileName = (exportId: string, format: ExportFormat) =>
  `logbird-events-${exportId}${format === 'jsonl-evidence' ? '-evidence' : ''}.${format === 'csv' ? 'csv' : 'jsonl'}`;

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * Downloads an approved request. The server streams exactly what the request pinned and names the export in a header.
 * `onExportId` runs as soon as that header is read, so a download that breaks midway can still be looked up by its id.
 */
export async function downloadEvidence(
  projectId: string,
  entry: Pick<EvidenceRequest, 'id' | 'format'>,
  signal: AbortSignal,
  onExportId: (id: string) => void,
) {
  const response = await fetch(pathFor(routes.evidenceRequests.export.path, { projectId, requestId: entry.id }), {
    credentials: 'same-origin',
    signal,
  });
  if (!response.ok) throw await toApiError(response);
  const exportId = response.headers.get(EXPORT_ID_HEADER);
  if (!exportId || !/^[a-f0-9-]{36}$/.test(exportId)) throw new Error('The export response is missing its record identifier.');
  onExportId(exportId);
  save(await response.blob(), exportFileName(exportId, entry.format));
  return exportId;
}

/** Saves the signed manifest next to the export file, in the shape the offline verifier reads. */
export async function downloadManifest(exportId: string) {
  const manifest = await evidenceApi.manifest(exportId);
  save(new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }), `logbird-events-${exportId}-manifest.json`);
}

/** Why an export has no manifest to download, in the reader's words. */
export function manifestProblem(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.code === 'manifest_unavailable') return 'This export was not signed, because the server had no signing key when it completed.';
    if (error.code === 'export_pending') return 'The export is still being recorded. Try again in a moment.';
    if (error.code === 'export_not_completed') return 'That export did not complete, so it has no manifest. Discard its file.';
  }
  return error instanceof Error ? error.message : 'Could not download the manifest.';
}
