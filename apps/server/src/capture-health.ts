import { captureHealthSchema, captureSourceSchema, MAX_CAPTURE_SOURCES } from '@logbird/contracts';
import { prisma } from '@logbird/database';
import { ApiError } from './errors';
import { databaseNow } from './webhook-routes';

/**
 * Keep the latest report of a producer's outbox. A report that cannot be read replaces the state too, as unknown: an
 * older `ok` must not stand in for it. Reports can arrive late or twice, so an older one never replaces a newer one.
 */
export async function storeCaptureHealth(projectId: string, body: unknown) {
  const source = captureSourceSchema.safeParse((body as { source?: unknown } | null)?.source).data;
  if (source === undefined)
    throw new ApiError(422, 'validation_error', 'Send a logbird.capture-health.v1 report with a source of 1 to 200 characters.');
  const parsed = captureHealthSchema.safeParse(body);
  // PostgreSQL JSON cannot hold NUL.
  const report = parsed.success && !JSON.stringify(parsed.data).includes(String.raw`\u0000`) ? parsed.data : null;
  const result = await prisma.$transaction(async (tx) => {
    // One report of a project at a time (project locks hash the project id with seeds 0 to 2, server admission uses 3).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${projectId}, 4))`;
    const receivedAt = await databaseNow(tx);
    const checkedAt = report ? new Date(report.checkedAt) : null;
    const id = { projectId_source: { projectId, source } };
    const stored = await tx.captureHealthReport.findUnique({ where: id });
    if (!stored && (await tx.captureHealthReport.count({ where: { projectId } })) >= MAX_CAPTURE_SOURCES)
      throw new ApiError(400, 'capture_source_limit_reached', `A project may have at most ${MAX_CAPTURE_SOURCES} report sources.`);
    // A producer clock that ran ahead must not block its later reports.
    const newest = stored?.checkedAt ? Math.min(+stored.checkedAt, +stored.receivedAt) : 0;
    const accepted = !checkedAt || +checkedAt >= newest;
    if (accepted) {
      const data = { receivedAt, checkedAt, ...(report && { report }) };
      await tx.captureHealthReport.upsert({ where: id, create: { projectId, source, ...data }, update: data });
    }
    return { source, receivedAt: receivedAt.toISOString(), accepted };
  });
  if (!report)
    throw new ApiError(
      422,
      'validation_error',
      'The report is not a readable logbird.capture-health.v1 report. Its state is now unknown.',
      parsed.error?.issues,
    );
  return result;
}
