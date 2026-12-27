import { AsyncLocalStorage } from 'node:async_hooks';

export type Transaction = (this: object, input: unknown, options?: unknown) => Promise<unknown>;
type Settlement = 'open' | 'committed' | 'uncertain' | 'rolled-back';
interface Entry {
  emit: (uncertain: boolean) => void;
  index: number;
}
interface Frame {
  owner: TransactionContext;
  enclosing?: Frame;
  kind: 'itx' | 'batch';
  id?: string | number;
  client?: object;
  events: Entry[];
  settlement: Settlement;
  rawControl: boolean;
  failedStatement: boolean;
  callbackReturned: boolean;
  batchAborts?: Set<unknown>;
}

type Location = { kind: 'root' | 'unknown' } | { kind: 'transaction'; frame: Frame; index: number };

const transactions = new AsyncLocalStorage<Frame[]>();
// A separate registry per installation keeps equal Prisma IDs on different clients isolated.
export interface TransactionContext {
  frames: Map<string, Set<Frame>>;
  /** Raw SQL opened a transaction outside `$transaction`: from then on, a root write can still be uncommitted. */
  sessionTransaction: boolean;
}
const transactionId = Symbol.for('prisma.client.transaction.id');
const transactionScope = Symbol.for('prisma.client.transaction.scope_context');

function interactiveId(client: object): string | undefined {
  try {
    const scope: unknown = Reflect.get(client, transactionScope);
    const id = scope && typeof scope === 'object' ? Reflect.get(scope, 'txId') : undefined;
    const value = id ?? Reflect.get(client, transactionId);
    if (typeof value === 'string') return value;
  } catch {
    // A missing transaction identifier disables association and before reads.
  }
}

export function locateTransaction(owner: TransactionContext, query: object): Location {
  try {
    const internal: unknown = Reflect.get(query, '__internalParams');
    if (!(internal && typeof internal === 'object' && 'transaction' in internal)) return { kind: 'unknown' };
    const tx = internal.transaction;
    if (tx === undefined) return { kind: owner.sessionTransaction ? 'unknown' : 'root' };
    const frames = transactions.getStore() ?? [];
    if (tx && typeof tx === 'object') {
      const { kind, id, index } = tx as Record<string, unknown>;
      if (kind === 'itx' && typeof id === 'string') {
        let frame = frames.find((current) => current.owner === owner && current.kind === 'itx' && current.id === id);
        // A pre-existing AsyncResource can lose the callback scope. Never guess between savepoints.
        if (!frame) {
          const active = owner.frames.get(id);
          if (active?.size === 1) [frame] = active;
        }
        if (frame) return { kind: 'transaction', frame, index: 0 };
      }
      if (kind === 'batch' && typeof id === 'number' && Number.isSafeInteger(id) && typeof index === 'number' && Number.isSafeInteger(index)) {
        const [frame] = frames;
        if (frame?.owner === owner && frame.kind === 'batch' && (frame.id === undefined || frame.id === id)) {
          frame.id = id;
          return { kind: 'transaction', frame, index };
        }
      }
    }
  } catch {
    // Prisma's private metadata may have a different shape in future versions.
  }
  return { kind: 'unknown' };
}

export function beforeClient(location: Location, root: object): object | undefined {
  if (location.kind === 'root') return root;
  if (location.kind === 'transaction' && location.frame.settlement === 'open') return location.frame.client;
}

export function statementFailed(location: Location): void {
  if (location.kind === 'transaction') location.frame.failedStatement = true;
}

const rejectedBatchCodes = new Set(['P2002', 'P2003', 'P2025', 'P2034']);

export function observeEngineRejection(owner: TransactionContext, params: unknown, error: unknown): void {
  const location = locateTransaction(owner, { __internalParams: params });
  if (location.kind !== 'transaction' || location.frame.kind !== 'batch') return;
  try {
    // The terminal engine returned a database rejection, which differs from a
    // hook throwing after a successful response or a connection losing the reply.
    const code: unknown = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined;
    if (typeof code === 'string' && rejectedBatchCodes.has(code)) {
      location.frame.batchAborts ??= new Set();
      location.frame.batchAborts.add(error);
    }
  } catch {
    // Keep the uncertainty fallback if the rejection cannot be classified.
  }
}

const rawOperation = /^\$(?:query|execute)Raw(?:Unsafe|Typed)?$/;
const transactionControl = /\b(?:savepoint|rollback|release|commit|abort|begin|end)\b|\bstart\s+transaction\b/i;
// Only as the statement itself: outside a transaction, `CASE ... END` and `DO $$ BEGIN` leave nothing open.
const opensTransaction = /^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:begin|start\s+transaction)\b/i;

export function observeRawControl(owner: TransactionContext, location: Location, operation: string, args: unknown): void {
  if (!rawOperation.test(operation)) return;
  let sql: unknown;
  try {
    if (Array.isArray(args)) sql = args[0];
    else if (args && typeof args === 'object') sql = Reflect.get(args, 'text') ?? Reflect.get(args, 'sql');
  } catch {
    // An unreadable raw statement can also contain transaction control.
  }
  if (location.kind !== 'transaction') {
    if (typeof sql === 'string' && opensTransaction.test(sql)) owner.sessionTransaction = true;
    return;
  }
  if (typeof sql === 'string' && !transactionControl.test(sql)) return;
  for (let frame: Frame | undefined = location.frame; frame; frame = frame.enclosing) frame.rawControl = true;
}

function deliver(frame: Frame, entry: Entry): void {
  if (frame.settlement === 'rolled-back') return;
  if (frame.settlement === 'open') {
    frame.events.push(entry);
    return;
  }
  const uncertain = frame.settlement === 'uncertain' || frame.failedStatement || frame.rawControl;
  if (frame.enclosing) {
    deliver(frame.enclosing, { ...entry, emit: (outerUncertain) => entry.emit(uncertain || outerUncertain) });
  } else {
    entry.emit(uncertain);
  }
}

export function enqueue(location: Location, emit: Entry['emit']): void {
  if (location.kind === 'transaction') deliver(location.frame, { emit, index: location.index });
  else emit(location.kind === 'unknown');
}

function settle(frame: Frame, outcome: Settlement): void {
  if (typeof frame.id === 'string') {
    const active = frame.owner.frames.get(frame.id);
    active?.delete(frame);
    if (active?.size === 0) frame.owner.frames.delete(frame.id);
  }
  frame.settlement = outcome;
  const events = frame.events.splice(0).sort((a, b) => a.index - b.index);
  for (const event of events) deliver(frame, event);
}

export function wrapTransaction(
  owner: TransactionContext,
  transaction: Transaction,
  observe: (client: object, owner: TransactionContext) => void,
): Transaction {
  return async function (input, options) {
    const parents = transactions.getStore() ?? [];
    const newFrame = (kind: Frame['kind']): Frame => ({
      owner,
      kind,
      settlement: 'open',
      events: [],
      failedStatement: false,
      rawControl: false,
      callbackReturned: false,
    });

    if (typeof input !== 'function') {
      const frame = newFrame('batch');
      let result: unknown;
      try {
        result = await transactions.run([frame, ...parents], () => transaction.call(this, input, options));
      } catch (error) {
        // A Prisma batch can have finished in the engine even when a query extension rejects the result.
        settle(frame, !frame.rawControl && frame.batchAborts?.has(error) ? 'rolled-back' : 'uncertain');
        throw error;
      }
      settle(frame, 'committed');
      return result;
    }

    let attempt: Frame | undefined;
    const callback = async (tx: object) => {
      if (attempt) settle(attempt, 'rolled-back');
      const frame = newFrame('itx');
      attempt = frame;
      frame.id = interactiveId(tx);
      if (frame.id !== undefined) {
        frame.client = tx;
        frame.enclosing = parents.find((parent) => parent.owner === owner && parent.kind === 'itx' && parent.id === frame.id);
        const active = owner.frames.get(frame.id) ?? new Set<Frame>();
        active.add(frame);
        owner.frames.set(frame.id, active);
      }
      observe(tx, owner);
      // Observe lazy Prisma promises within this attempt's context.
      const result = await transactions.run([frame, ...parents], async () => input(tx));
      frame.callbackReturned = true;
      return result;
    };

    let result: unknown;
    try {
      result = await transaction.call(this, callback, options);
    } catch (error) {
      if (attempt) settle(attempt, attempt.callbackReturned || attempt.rawControl ? 'uncertain' : 'rolled-back');
      throw error;
    }
    if (attempt) settle(attempt, attempt.callbackReturned ? 'committed' : 'uncertain');
    return result;
  };
}
