import type { EventInput } from '@logbird/sdk';
import type { AuditCarrier } from '@logbird/sdk/integration';
import type { Outbox } from './outbox';
import { requireTransaction, run, type SqlClient } from './sql';

/** Who and what the events belong to: `await audit.carrier()` in a request, the carrier a job was given in a worker. */
export interface TransactionIdentity extends Partial<AuditCarrier> {
  executor?: EventInput['executor'];
}

/** Stores one event in the transaction and returns its id. What the event states itself wins over the identity. */
export type TransactionAudit = (action: string, event?: Partial<EventInput>) => Promise<string>;

/**
 * An `audit()` for one open transaction. Each event gets the identity, and each of its changes that states no `commit`
 * gets `{ state: 'committed', id }` with the id of this transaction (`pg_xact_status(id::xid8)` looks it up).
 *
 * That is evidence and not a prediction because the event is a row of the same transaction: if it does not commit, the
 * statement does not exist. So pass only changes this transaction wrote, and state `commit` yourself on any other.
 */
export function transactionAudit(outbox: Pick<Outbox, 'enqueue'>, transaction: SqlClient, identity: TransactionIdentity = {}): TransactionAudit {
  requireTransaction(transaction);
  const { actor, impersonator, tenant, executor, ...context } = identity;
  const parties = Object.fromEntries(Object.entries({ actor, impersonator, tenant, executor }).filter(([, value]) => value !== undefined));
  let transactionId: Promise<string | undefined> | undefined;
  const readTransactionId = async () => {
    const [row] = await run<{ id: string }>(transaction, 'result AS (SELECT pg_current_xact_id()::text AS id)', []);
    return row?.id;
  };

  return async (action, event = {}) => {
    let { changes } = event;
    if (changes?.some(({ commit }) => !commit)) {
      transactionId ??= readTransactionId();
      const commit = { state: 'committed' as const, id: await transactionId };
      changes = changes.map((change) => (change.commit ? change : { ...change, commit }));
    }
    const [id] = await outbox.enqueue(transaction, {
      ...parties,
      ...event,
      action,
      context: { ...context, ...event.context },
      ...(changes && { changes }),
    });
    return id as string;
  };
}
