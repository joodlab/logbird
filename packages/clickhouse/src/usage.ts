import type { ClickHouseClient } from './client';
import { read } from './queries';

/**
 * Estimated bytes on disk of each project's events. Projects share data parts, so no exact figure exists: every part's
 * compressed size is divided by its rows. Reads one sorted column of the named projects, never event contents.
 * Throws when storage is unavailable or the count exceeds its time budget; the caller reports the figure as unknown.
 */
export async function projectStorageEstimates(ch: ClickHouseClient, projectIds: string[]): Promise<Map<string, number>> {
  if (!projectIds.length) return new Map();
  const rows = await read<{ project_id: string; bytes: string }>(
    ch,
    `SELECT e.project_id AS project_id, toString(toUInt64(sum(e.n * p.bytes_per_row))) AS bytes
     FROM (SELECT project_id, _part AS part, count() AS n FROM events WHERE project_id IN {projects:Array(String)} GROUP BY project_id, part) AS e
     INNER JOIN (SELECT name, data_compressed_bytes / rows AS bytes_per_row FROM system.parts
       WHERE database = currentDatabase() AND table = 'events' AND active AND rows > 0) AS p ON p.name = e.part
     GROUP BY project_id`,
    { projects: projectIds },
  );
  const estimates = new Map(projectIds.map((id) => [id, 0]));
  for (const row of rows) estimates.set(row.project_id, Number(row.bytes));
  return estimates;
}
