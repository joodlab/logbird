/**
 * Finds events whose project or workspace no longer exists in Postgres (docs/account-and-workspace-deletion.md).
 *
 *   pnpm orphans                                     dry run: lists them, changes nothing
 *   pnpm orphans --purge ID --confirm ID --events N  removes one, after checking everything again
 *
 * Removal takes one id, the same id again, and the number of events the dry run listed for it. It refuses anything but
 * local databases whose names contain "scratch".
 */
import { parseArgs } from 'node:util';
import { closeProjectLocks, prisma } from '@logbird/database';
import { clickhouse, maintenanceClickhouse, queryClickhouse } from '../apps/server/src/clickhouse';
import { findOrphanedStreams, removeOrphanedStream } from '../apps/server/src/orphans';
import { closeRetentionQueue } from '../apps/worker/src/queue';

const { values } = parseArgs({ options: { purge: { type: 'string' }, confirm: { type: 'string' }, events: { type: 'string' } } });
try {
  if (values.purge === undefined) {
    if (values.confirm !== undefined || values.events !== undefined) throw new Error('--confirm and --events go with --purge ID.');
    console.log(JSON.stringify(await findOrphanedStreams(), null, 2));
    console.log('\nDry run: nothing changed.');
  } else {
    if (!/^\d+$/.test(values.events ?? '')) throw new Error('--events N is required: the number of events the dry run listed.');
    await removeOrphanedStream({
      projectId: values.purge,
      confirm: values.confirm,
      events: Number(values.events),
    });
    console.log(`Removed ${values.purge}.`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await Promise.allSettled([
    clickhouse.close(),
    maintenanceClickhouse.close(),
    queryClickhouse?.close(),
    closeRetentionQueue(),
    closeProjectLocks(),
    prisma.$disconnect(),
  ]);
}
