import { AsyncLocalStorage } from 'node:async_hooks';

export type Transaction = (this: object, input: unknown, options?: unknown) => Promise<unknown>;

type Emit = () => void;
interface Frame {
  parent?: Frame;
  kind: 'itx' | 'batch';
  id?: string | number;
  client?: object;
  events: { emit: Emit; index: number }[];
  closed: boolean;
}

const transactions = new AsyncLocalStorage<Frame>();
export const wrappedTransactions = new WeakSet<Transaction>();

// Prisma 6 and 7 expose neither commit callbacks nor transaction identity in query extensions.
// Keep the optional runtime metadata in this file so a changed implementation degrades safely.
const transactionId = Symbol.for('prisma.client.transaction.id');
const transactionScope = Symbol.for('prisma.client.transaction.scope_context');

function interactiveId(client: object): string | undefined {
  const properties = client as Record<symbol, unknown>;
  const scope = properties[transactionScope] as { txId?: unknown } | undefined;
  const id = scope?.txId ?? properties[transactionId];
  if (typeof id === 'string') return id;
}

export function locateTransaction(query: object): {
  frame?: Frame;
  index: number;
  beforeRead: 'root' | 'transaction' | 'unavailable';
  unknown: boolean;
} {
  const internal = (query as { __internalParams?: { transaction?: unknown } }).__internalParams;
  if (internal && 'transaction' in internal && internal.transaction === undefined) {
    return { index: 0, beforeRead: 'root', unknown: false };
  }
  const tx = internal?.transaction as { kind?: unknown; id?: unknown; index?: unknown } | undefined;
  if (tx?.kind === 'itx' && typeof tx.id === 'string') {
    for (let frame = transactions.getStore(); frame; frame = frame.parent) {
      if (frame.kind === 'itx' && frame.id === tx.id) {
        return { frame, index: 0, beforeRead: frame.client && !frame.closed ? 'transaction' : 'unavailable', unknown: false };
      }
    }
  }
  if (tx?.kind === 'batch' && typeof tx.id === 'number' && typeof tx.index === 'number') {
    const frame = transactions.getStore();
    if (frame?.kind === 'batch' && (frame.id === undefined || frame.id === tx.id)) {
      frame.id = tx.id;
      return { frame, index: tx.index, beforeRead: 'unavailable', unknown: false };
    }
  }
  return { index: 0, beforeRead: 'unavailable', unknown: true };
}

export function enqueue(location: ReturnType<typeof locateTransaction>, emit: Emit): void {
  if (!location.frame) emit();
  else if (!location.frame.closed) location.frame.events.push({ emit, index: location.index });
}

export function wrapTransaction(transaction: Transaction): Transaction {
  const wrapped: Transaction = async function (input, options) {
    const frame: Frame = {
      parent: transactions.getStore(),
      kind: typeof input === 'function' ? 'itx' : 'batch',
      events: [],
      closed: false,
    };
    const callback =
      typeof input === 'function'
        ? (tx: object) => {
            const id = interactiveId(tx);
            if (id !== undefined) {
              frame.id = id;
              frame.client = tx;
            }
            return input(tx);
          }
        : input;
    let result: unknown;
    try {
      result = await transactions.run(frame, () => transaction.call(this, callback, options));
    } finally {
      frame.closed = true;
    }
    // Newer Prisma runtimes can release a savepoint without committing the enclosing transaction.
    for (let parent = frame.parent; parent && frame.kind === 'itx' && frame.id !== undefined; parent = parent.parent) {
      if (parent.kind !== 'itx' || parent.id !== frame.id) continue;
      if (!parent.closed) {
        for (const event of frame.events) parent.events.push(event);
      }
      return result;
    }
    for (const event of frame.events.sort((a, b) => a.index - b.index)) event.emit();
    return result;
  };
  wrappedTransactions.add(wrapped);
  return wrapped;
}
