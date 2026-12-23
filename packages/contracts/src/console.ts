import { z } from 'zod';
import { apiKeySchema, EVENT_STORAGE_LIMIT_DAYS, projectSchema, savedViewSchema } from './api';

/** Workspace means organization profile changes; invitations and auth have their own filters. */
export const WORKSPACE_ACTIVITY_CATEGORIES = [
  ['project', 'Projects'],
  ['api_key', 'API keys'],
  ['member', 'Members'],
  ['saved_view', 'Views'],
  ['organization', 'Workspace'],
  ['invite_link', 'Invite links'],
  ['auth', 'Sign-ins & sessions'],
  ['export', 'Exports'],
] as const;

/**
 * Response envelopes for console endpoints whose shape `api.ts` left implicit (matching what
 * apps/server returns). Lists are `{ data: [...] }`; `/live` and `/operations/:id` return a bare
 * `AuditEvent[]`; DELETE endpoints answer 204.
 */

export const projectListResponseSchema = z.object({ data: z.array(projectSchema) });
export type ProjectListResponse = z.infer<typeof projectListResponseSchema>;

export const apiKeyListResponseSchema = z.object({ data: z.array(apiKeySchema) });
export type ApiKeyListResponse = z.infer<typeof apiKeyListResponseSchema>;

export const savedViewListResponseSchema = z.object({ data: z.array(savedViewSchema) });
export type SavedViewListResponse = z.infer<typeof savedViewListResponseSchema>;

/** `GET /api/projects/:projectId/retention` — what Settings → Retention shows next to the selector. */
export const retentionStatusQuerySchema = z.object({
  /** Candidate retention window in days; preview is read-only and never purges. */
  preview: z.coerce.number().int().min(1).max(3650).optional(),
});

export const retentionStatusSchema = z.object({
  retentionDays: z.number().int(),
  /** Oldest event still stored, or null when the project is empty. */
  oldestEventAt: z.string().nullable(),
  /** Next registered hourly scheduler occurrence; null if no scheduler is registered. */
  nextPurgeAt: z.string().nullable(),
  /** True while a `retention_pause` stops Logbird's retention runs. The storage limit below still applies. Absent from older servers. */
  purgePaused: z.boolean().optional(),
  /** EVENT_STORAGE_LIMIT_DAYS. Absent from older servers. */
  storageLimitDays: z.literal(EVENT_STORAGE_LIMIT_DAYS).optional(),
  /**
   * When the storage limit first reaches an event stored now: from then on ClickHouse deletes this project's oldest
   * arrivals, whatever safeguards it has. Null when the project is empty; absent from older servers.
   */
  storageExpiryFrom: z.string().nullable().optional(),
  /** Stored rows older than the candidate cutoff; null when preview was omitted. */
  previewDeletedEvents: z.number().int().nullable(),
  lastRun: z
    .object({
      startedAt: z.string(),
      finishedAt: z.string().nullable(),
      deletedEvents: z.number().int().nullable(),
      // running | staging | materializing | completed | canceled | failed. `staging` and `materializing` belong to the
      // hourly background run (#268): ingest and reads continue while ClickHouse finishes its DELETEs.
      status: z.string(),
      cutoff: z.string(),
      error: z.string().nullable(),
    })
    .nullable(),
});
export type RetentionStatus = z.infer<typeof retentionStatusSchema>;
