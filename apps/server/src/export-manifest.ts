import { type ExportManifest, exportManifestSchema, type ReadScope } from '@logbird/contracts';
import { type AuditPayload, auditNamespace, type Prisma } from '@logbird/database';
import { env } from './env';
import { loadManifestSigner } from './manifest-signer';

/** Null when this instance has no signing key: exports then work as before and have no manifest. */
export const manifestSigner = env.LOGBIRD_INTEGRITY_SIGNING_KEY ? loadManifestSigner(env.LOGBIRD_INTEGRITY_SIGNING_KEY) : null;

/** The parts of the frozen `export.completed` record (data-routes.ts, runExport) a manifest is built from. */
type CompletedExport = {
  occurredAt: string;
  actor: { type: string; id: string; name: string };
  metadata: {
    access?: { apiKeyId: string; jti: string | null; scope: ReadScope | null };
    evidenceRequest?: ExportManifest['approval'];
    export: {
      exportId: string;
      projectId: string;
      format: string;
      schemaVersion: number;
      query: string;
      lang: string;
      receivedBefore: string;
      from: string;
      to: string;
      rows: number;
      bytes: number;
      sha256: string;
    };
  };
};

export function buildExportManifest(
  record: CompletedExport,
  facts: { issuer: string; workspaceId: string; retentionDays: number | null },
): ExportManifest {
  const { access, evidenceRequest, export: file } = record.metadata;
  const scope = access?.scope ?? null;
  const masks = scope?.mask ?? [];
  const cutoff = facts.retentionDays === null ? null : new Date(Date.parse(record.occurredAt) - facts.retentionDays * 86_400_000).toISOString();
  const limits: ExportManifest['coverage']['limits'] = ['not_client_receipt', 'stored_events_only', 'event_truth_unverified'];
  if (file.query) limits.push('filtered');
  if (scope) limits.push('scoped');
  if (masks.length) limits.push('masked');
  if (file.format !== 'jsonl-evidence') limits.push('normalized_only');
  if (cutoff && file.from < cutoff) limits.push('starts_before_retention');
  if (file.to > file.receivedBefore) limits.push('range_not_ended');
  return exportManifestSchema.parse({
    v: 1,
    issuer: facts.issuer,
    exportId: file.exportId,
    workspaceId: facts.workspaceId,
    projectId: file.projectId,
    format: file.format,
    exportSchemaVersion: file.schemaVersion,
    file: { sha256: file.sha256, bytes: file.bytes, rows: file.rows },
    range: { from: file.from, to: file.to },
    receivedBefore: file.receivedBefore,
    query: { lang: file.lang, text: file.query },
    scope,
    masks,
    requestedBy: { ...record.actor, impersonator: null, viewerTokenId: access?.jti ?? null },
    approval: evidenceRequest ?? null,
    completion: { state: 'completed', at: record.occurredAt },
    coverage: { retentionDays: facts.retentionDays, limits },
  });
}

/** Runs in the transaction that confirms `export.completed`: a manifest exists only for a recorded completion. */
export async function recordCompletedExport(tx: Prisma.TransactionClient, stream: string, payload: AuditPayload) {
  const record = payload as unknown as CompletedExport;
  const { access, evidenceRequest, export: file } = record.metadata;
  if (evidenceRequest)
    await tx.evidenceRequest.updateMany({
      where: { id: evidenceRequest.requestId },
      data: { lastExportId: file.exportId, lastExportedAt: new Date(record.occurredAt) },
    });
  if (!manifestSigner) return;
  const project = await tx.project.findUnique({ where: { id: file.projectId }, select: { retentionDays: true } });
  const workspaceId = stream.slice('ws:'.length);
  let jws: string;
  try {
    jws = manifestSigner.sign(buildExportManifest(record, { issuer: env.APP_URL, workspaceId, retentionDays: project?.retentionDays ?? null }));
  } catch {
    // The completion itself is true and must still be recorded; without a manifest the lookup says so.
    console.error(JSON.stringify({ level: 'error', event: 'export.manifest_failed', exportId: file.exportId }));
    return;
  }
  await tx.exportManifest.create({
    data: {
      exportId: file.exportId,
      namespace: auditNamespace(),
      organizationId: workspaceId,
      projectId: file.projectId,
      apiKeyId: access?.apiKeyId ?? null,
      viewerTokenId: access?.jti ?? null,
      kid: manifestSigner.kid,
      jws,
    },
  });
}
