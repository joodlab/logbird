import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { closeProjectLocks, prisma } from '@logbird/database';
import { captureDeletions } from './src/deletion-inventory';

const { values } = parseArgs({ options: { capture: { type: 'string' }, inventory: { type: 'string' }, confirm: { type: 'string' } } });
try {
  if (values.capture && values.inventory === undefined && values.confirm === undefined) {
    const receipts = await captureDeletions();
    await writeFile(values.capture, JSON.stringify(receipts), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ workspaces: receipts.workspaces.length, accounts: receipts.accounts.length }));
  } else if (values.inventory && values.capture === undefined) {
    const raw = await readFile(values.inventory, 'utf8');
    const { reconcileDeletions } = await import('./src/deletion-recovery');
    const { clickhouse, maintenanceClickhouse, queryClickhouse } = await import('./src/clickhouse');
    try {
      console.log(JSON.stringify(await reconcileDeletions(raw, values.confirm)));
    } finally {
      await Promise.all([clickhouse.close(), maintenanceClickhouse.close(), queryClickhouse?.close()]);
    }
  } else throw new Error('Use --capture FILE or --inventory FILE [--confirm DIGEST].');
} finally {
  await Promise.all([closeProjectLocks(), prisma.$disconnect()]);
}
