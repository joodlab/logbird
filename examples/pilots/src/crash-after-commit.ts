// Child process for host.test.ts: commits a business change, then dies before anything is delivered.
import { PilotHost } from './host.ts';

const [path = ''] = process.argv.slice(2);
new PilotHost(path).transact((tx) => {
  tx.put('journal', 'books_orchid', 'je_1', { status: 'posted', amount: '1250.00' });
  tx.record({ id: 'crash-1', action: 'journal.post', targets: [{ type: 'journal', id: 'je_1' }] });
});
process.exit(7);
