import { z } from 'zod';
import { appliedRangeSchema, EVENT_STORAGE_LIMIT_DAYS, EXPORT_SCHEMA_VERSION, exportFormatSchema, readScopeSchema, scopeMaskSchema } from './api';
import { MAX_QUERY_BYTES_WITH_ATTRIBUTE_PREFIXES } from './query-syntax';

const instant = z.iso.datetime({ precision: 3 });
const person = z.object({ id: z.string(), name: z.string() });

/* ------------------------------------------------------------------ */
/* Signed export manifest                                              */
/* ------------------------------------------------------------------ */

/** The JWS `typ` header of an export manifest: a compact JWS (RFC 7515) signed with Ed25519 (`alg: EdDSA`, RFC 8037). */
export const EXPORT_MANIFEST_TYP = 'logbird-export-manifest+jws';

/**
 * What a manifest does not establish, signed with it so a file's limits travel with the file. The first three always
 * apply; the rest describe this export. Meanings: docs/export-evidence.md#what-a-manifest-does-not-show.
 */
export const exportManifestLimitSchema = z.enum([
  'not_client_receipt',
  'stored_events_only',
  'event_truth_unverified',
  'filtered',
  'scoped',
  'masked',
  'normalized_only',
  'starts_before_retention',
  'range_not_ended',
]);

const exportApprovalSchema = z.object({
  requestId: z.string(),
  reason: z.string(),
  requestedBy: person,
  approvedBy: person,
  approvedAt: instant,
  /** The schedule that opened the request, or null when a person did. */
  scheduleId: z.string().nullable(),
});

/** The signed payload. It exists only for an export whose completion was recorded; see docs/export-evidence.md. */
export const exportManifestSchema = z.object({
  v: z.literal(1),
  /** The origin of the instance that signed (APP_URL). A label, not proof of identity: the key is. */
  issuer: z.string(),
  exportId: z.uuid(),
  workspaceId: z.string(),
  projectId: z.string(),
  format: exportFormatSchema,
  exportSchemaVersion: z.literal(EXPORT_SCHEMA_VERSION),
  file: z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), bytes: z.number().int().nonnegative(), rows: z.number().int().nonnegative() }),
  /** The window applied, on `timestamp`: `from` inclusive, `to` exclusive. */
  range: appliedRangeSchema,
  /** Only events received at or before this instant are in the file. */
  receivedBefore: instant,
  query: z.object({ lang: z.enum(['query', 'sql']), text: z.string() }),
  scope: readScopeSchema.nullable(),
  masks: z.array(scopeMaskSchema),
  requestedBy: z.object({
    type: z.enum(['user', 'api_key']),
    id: z.string(),
    name: z.string(),
    /** Who acted as this requester. Logbird has no console impersonation, so it is always null in version 1. */
    impersonator: person.nullable(),
    /** Set when a viewer token of the API key ran the export. */
    viewerTokenId: z.string().nullable(),
  }),
  approval: exportApprovalSchema.nullable(),
  completion: z.object({ state: z.literal('completed'), at: instant }),
  coverage: z.object({
    /** The retention policy when the manifest was signed; null if the project was gone by then. */
    retentionDays: z.number().int().positive().nullable(),
    limits: z.array(exportManifestLimitSchema),
  }),
});
export type ExportManifest = z.infer<typeof exportManifestSchema>;

export const exportManifestResponseSchema = z.object({
  exportId: z.uuid(),
  /** RFC 7638 thumbprint of the signing key. */
  kid: z.string(),
  manifest: z.string().meta({ description: 'Compact JWS. Save it next to the export file and check both with the offline verifier.' }),
});
export type ExportManifestResponse = z.infer<typeof exportManifestResponseSchema>;

/** `GET /v1/integrity/keys`: a JWK Set (RFC 7517). Empty when this instance does not sign manifests. */
export const integrityKeysSchema = z.object({
  keys: z.array(
    z.object({
      kty: z.literal('OKP'),
      crv: z.literal('Ed25519'),
      x: z.string(),
      kid: z.string(),
      alg: z.literal('EdDSA'),
      use: z.literal('sig'),
    }),
  ),
});
export type IntegrityKeys = z.infer<typeof integrityKeysSchema>;

/* ------------------------------------------------------------------ */
/* Project safeguards                                                  */
/* ------------------------------------------------------------------ */

/**
 * Opt-in project safeguards. Nothing changes for a project without one.
 * - `retention_lock`: retention cannot be lowered, and the project and its sample data cannot be deleted. Events still
 *   expire under the policy in force.
 * - `retention_pause`: everything `retention_lock` does, and Logbird's retention runs delete no events. It is not an
 *   indefinite hold: ClickHouse still deletes each event EVENT_STORAGE_LIMIT_DAYS after it was received.
 * - `export_approval`: every export needs an approved evidence request.
 * Releasing any of them takes two workspace owners: one asks, another confirms.
 */
export const SAFEGUARD_KINDS = ['retention_lock', 'retention_pause', 'export_approval'] as const;
export const safeguardKindSchema = z.enum(SAFEGUARD_KINDS);
export type SafeguardKind = z.infer<typeof safeguardKindSchema>;

const reason = z.string().trim().min(3).max(500);
export const createSafeguardSchema = z.object({ kind: safeguardKindSchema, reason }).strict();
export const safeguardSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: safeguardKindSchema,
  reason: z.string(),
  createdBy: person,
  createdAt: instant,
  /** Events are deleted this many days after they were received, even while this is active. Null for `export_approval`. */
  storageLimitDays: z.literal(EVENT_STORAGE_LIMIT_DAYS).nullable(),
  releaseRequestedBy: person.nullable(),
  releaseRequestedAt: instant.nullable(),
  releasedBy: person.nullable(),
  releasedAt: instant.nullable(),
});
export type Safeguard = z.infer<typeof safeguardSchema>;
export const safeguardListResponseSchema = z.object({ data: z.array(safeguardSchema) });

/* ------------------------------------------------------------------ */
/* Evidence requests and schedules                                     */
/* ------------------------------------------------------------------ */

/** An approved request can be exported by its requester for this long. */
export const EVIDENCE_APPROVAL_DAYS = 7;
const evidenceQuery = z.string().max(MAX_QUERY_BYTES_WITH_ATTRIBUTE_PREFIXES).default('');
const bound = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString());

/** The request pins what will be exported; the export route takes no parameters of its own. */
export const createEvidenceRequestSchema = z
  .object({ format: exportFormatSchema, from: bound, to: bound, q: evidenceQuery, reason })
  .strict()
  .refine((input) => input.from < input.to, { message: 'from must be before to.', path: ['from'] });
export const decideEvidenceRequestSchema = z.object({ note: z.string().trim().max(500).optional() }).strict();

export const evidenceRequestSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  format: exportFormatSchema,
  from: instant,
  to: instant,
  q: z.string(),
  reason: z.string(),
  /** `expired`: approved, but not exported within EVIDENCE_APPROVAL_DAYS. */
  status: z.enum(['pending', 'approved', 'rejected', 'canceled', 'expired']),
  requestedBy: person,
  scheduleId: z.string().nullable(),
  createdAt: instant,
  decidedBy: person.nullable(),
  decidedAt: instant.nullable(),
  decisionNote: z.string().nullable(),
  expiresAt: instant.nullable(),
  /** The latest completed export of this request. */
  lastExportId: z.string().nullable(),
  lastExportedAt: instant.nullable(),
});
export type EvidenceRequest = z.infer<typeof evidenceRequestSchema>;
export const evidenceRequestListResponseSchema = z.object({ data: z.array(evidenceRequestSchema) });

/** UTC calendar periods; weeks start on Monday. */
export const evidenceCadenceSchema = z.enum(['daily', 'weekly', 'monthly']);
export type EvidenceCadence = z.infer<typeof evidenceCadenceSchema>;
export const createEvidenceScheduleSchema = z
  .object({ cadence: evidenceCadenceSchema, format: exportFormatSchema, q: evidenceQuery, reason })
  .strict();
/** Opens a pending evidence request for each ended period. It never approves, exports or sends anything. */
export const evidenceScheduleSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  cadence: evidenceCadenceSchema,
  format: exportFormatSchema,
  q: z.string(),
  reason: z.string(),
  createdBy: person,
  createdAt: instant,
  /** When the current period ends and its request is opened; null once disabled. */
  nextRunAt: instant.nullable(),
  /** `owner_left`: its creator, who would be the requester, is no longer in the workspace. */
  disabledReason: z.enum(['owner_left']).nullable(),
});
export type EvidenceSchedule = z.infer<typeof evidenceScheduleSchema>;
export const evidenceScheduleListResponseSchema = z.object({ data: z.array(evidenceScheduleSchema) });
