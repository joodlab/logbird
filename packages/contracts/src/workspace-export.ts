import { z } from 'zod';
import { appliedRangeSchema, projectSchema, savedViewSchema, workspaceSchema } from './api';

/** The layout of the archive that `GET /api/workspace/export` streams. */
export const WORKSPACE_EXPORT_VERSION = 1 as const;
/** How many projects need export approval, and so are not in the archive, when it starts. */
export const WORKSPACE_EXPORT_EXCLUDED_HEADER = 'X-Logbird-Excluded-Projects';

const instant = z.iso.datetime({ precision: 3 });

/** `workspace.json` */
export const workspaceExportWorkspaceSchema = z.object({
  workspace: workspaceSchema.extend({ createdAt: z.string() }),
  members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() })),
});

/** `projects/<slug>/project.json` */
export const workspaceExportProjectSchema = z.object({
  project: projectSchema.omit({ lastEventAt: true, eventsLast24h: true }),
  savedViews: z.array(savedViewSchema),
});

/** Never in the archive, whoever asks for it. */
export const WORKSPACE_EXPORT_OMITS = [
  'api_keys',
  'sessions_and_sign_in_data',
  'invitations',
  'webhooks',
  'alert_rules',
  'support_cases',
  'safeguards_and_evidence_requests',
  'usage',
] as const;

/** `manifest.json`, written last: an archive without it is incomplete. */
export const workspaceExportManifestSchema = z.object({
  v: z.literal(WORKSPACE_EXPORT_VERSION),
  workspaceExportId: z.uuid(),
  workspaceId: z.string(),
  requestedBy: z.object({ id: z.string(), name: z.string() }),
  startedAt: instant,
  finishedAt: instant,
  /** Each file is its own export, read one after another: there is no single moment that all of them show. */
  eventFiles: z.array(
    z.object({
      path: z.string(),
      /** Null for workspace activity. */
      projectId: z.string().nullable(),
      /** Its record in workspace activity, and its signed manifest when the server signs them. */
      exportId: z.uuid(),
      rows: z.number().int().nonnegative(),
      bytes: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      range: appliedRangeSchema,
      /** Only events received at or before this instant are in the file. */
      receivedBefore: instant,
    }),
  ),
  /** Projects whose events are not in the archive. */
  excludedProjects: z.array(z.object({ id: z.string(), name: z.string(), reason: z.enum(['export_approval_required', 'deleted']) })),
  omitted: z.array(z.enum(WORKSPACE_EXPORT_OMITS)),
});
export type WorkspaceExportManifest = z.infer<typeof workspaceExportManifestSchema>;
