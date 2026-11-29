import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { EntityId, EventInput, Logbird } from '@logbird/sdk';
import type { Audit } from '@logbird/sdk/integration';
import { enqueue, locateTransaction, type Transaction, wrappedTransactions, wrapTransaction } from './transactions';

export type PrismaRow = Readonly<Record<string, unknown>>;
export type PrismaWrite = 'create' | 'update' | 'upsert' | 'delete' | 'createMany' | 'updateMany' | 'deleteMany';
export type PrismaVerb = 'created' | 'updated' | 'deleted';

export interface PrismaCapture {
  capture: 'full' | 'summary' | 'skip';
  /** Defaults to id. Set explicitly for another primary key or a compound primary key. */
  primaryKey?: string | readonly string[];
  fields?: {
    include?: readonly string[];
    exclude?: readonly string[];
    values?: 'all' | 'names-only';
  };
}

export type LogbirdPrismaOptions = {
  models: Readonly<Record<string, PrismaCapture>>;
  defaultCapture?: PrismaCapture;
  readBefore?: boolean | 'best-effort';
  systemActor?: EventInput['actor'];
  action?: (model: string, verb: PrismaVerb, operation: PrismaWrite) => string;
  tenant?: (model: string, row: PrismaRow | undefined) => EventInput['tenant'];
  onError?: (error: Error) => void;
} & ({ audit: Audit; client?: never } | { audit?: never; client: Pick<Logbird, 'track'> });

const scopes = new AsyncLocalStorage<{ audit: Audit; parentEventId?: string }>();

export function withPrismaAudit<T>(audit: Audit, run: () => T | PromiseLike<T>, context?: { parentEventId?: string }): Promise<T> {
  // Prisma promises start executing only when observed. Assimilate them within the request scope.
  return scopes.run({ audit, parentEventId: context?.parentEventId }, async () => run());
}

interface Query {
  model: string;
  operation: string;
  args: { where?: PrismaRow; data?: PrismaRow; update?: PrismaRow };
  query(args: Query['args']): PromiseLike<unknown>;
}

interface Delegate {
  fields: PrismaRow;
  findUnique(args: { where: PrismaRow; select: Record<string, boolean> }): PromiseLike<PrismaRow | null>;
}

const verbs = {
  create: 'created',
  update: 'updated',
  upsert: 'updated',
  delete: 'deleted',
  createMany: 'created',
  updateMany: 'updated',
  deleteMany: 'deleted',
} as const satisfies Record<PrismaWrite, PrismaVerb>;

function isWrite(operation: string): operation is PrismaWrite {
  return Object.hasOwn(verbs, operation);
}

function delegate(client: object, model: string): Delegate {
  const name = model.charAt(0).toLowerCase() + model.slice(1);
  const modelDelegate = (client as Record<string, Delegate>)[name];
  if (!modelDelegate) throw new Error(`Logbird Prisma could not find the ${model} delegate`);
  return modelDelegate;
}

function keysFor(policy: PrismaCapture): readonly string[] {
  const key = policy.primaryKey ?? 'id';
  return typeof key === 'string' ? [key] : key;
}

function allowed(policy: PrismaCapture, key: string): boolean {
  return (policy.fields?.include?.includes(key) ?? true) && !policy.fields?.exclude?.includes(key);
}

function entityId(value: unknown): EntityId | undefined {
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'string' && value.trim().length > 0 && value.length <= 256) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
}

function rowId(keys: readonly string[], row: PrismaRow | undefined): EntityId | undefined {
  const [first] = keys;
  if (first === undefined) return undefined;
  if (keys.length === 1) return entityId(row?.[first]);
  const parts = keys.map((key) => entityId(row?.[key]));
  if (parts.every((value) => value !== undefined)) return entityId(JSON.stringify(parts));
}

function jsonValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? String(item) : item)));
}

// TODO: Switch to the SDK's changesBetween once it is available.
function changes(
  fields: string[],
  namesOnly: boolean,
  before: PrismaRow | undefined,
  after: PrismaRow | undefined,
): NonNullable<EventInput['changes']> {
  return fields.flatMap((field) => {
    const oldValue = jsonValue(before?.[field]);
    const newValue = jsonValue(after?.[field]);
    if (isDeepStrictEqual(oldValue, newValue)) return [];
    if (namesOnly) return [{ field }];
    return [{ field, ...(oldValue === undefined ? {} : { before: oldValue }), ...(newValue === undefined ? {} : { after: newValue }) }];
  });
}

function report(options: LogbirdPrismaOptions, error: unknown): void {
  try {
    const result = options.onError?.(error instanceof Error ? error : new Error('Logbird Prisma capture failed', { cause: error }));
    void Promise.resolve(result).catch(() => undefined);
  } catch {
    // A diagnostic callback must never change the write outcome.
  }
}

function buildEvent(
  options: LogbirdPrismaOptions,
  policy: PrismaCapture,
  { model, operation, args }: Query & { operation: PrismaWrite },
  result: unknown,
  before: PrismaRow | null | undefined,
  fields: string[],
  unknown: boolean,
): EventInput | undefined {
  const bulk = operation.endsWith('Many');
  const count = bulk ? (result as { count: number }).count : undefined;
  if (count === 0) return;
  const row = bulk ? undefined : (result as PrismaRow);
  const verb = operation === 'upsert' && before === null ? 'created' : verbs[operation];
  const metadata = {
    model,
    operation,
    ...(bulk ? { count } : {}),
    ...(operation === 'upsert' && before === undefined ? { upsertBranch: 'unknown' } : {}),
    ...(unknown ? { transaction: 'uncommitted-unknown' } : {}),
  };
  const event: EventInput = {
    action: options.action?.(model, verb, operation) ?? `${model.toLowerCase()}.${verb}`,
    occurredAt: new Date().toISOString(),
    outcome: 'success',
    metadata,
  };
  const tenant = options.tenant?.(model, row);
  if (tenant) event.tenant = tenant;
  if (bulk) return event;
  const keys = keysFor(policy);
  const id = rowId(keys, row);
  if (id === undefined) throw new Error(`Logbird Prisma could not read the ${model} primary key from the write result`);
  event.targets = [{ type: model, id }];
  if (policy.capture === 'full') {
    const deleted = verb === 'deleted';
    const oldRow = deleted ? row : before && rowId(keys, before) === id ? before : undefined;
    const data = operation === 'upsert' ? args.update : args.data;
    const selected = fields.filter(
      (key) => row && Object.hasOwn(row, key) && (deleted || verb === 'created' || oldRow || (data && Object.hasOwn(data, key))),
    );
    const entries = changes(selected, policy.fields?.values === 'names-only', oldRow, deleted ? undefined : row);
    if (entries.length) event.changes = entries;
  }
  return event;
}

export function logbirdPrisma(options: LogbirdPrismaOptions): <Client extends { $extends(extension: never): unknown }>(client: Client) => Client {
  const warned = new Set<string>();

  return (client) => {
    const transaction = (client as typeof client & { $transaction: Transaction }).$transaction;
    if (wrappedTransactions.has(transaction)) return client;

    async function capture(query: Query): Promise<unknown> {
      const { model, operation, args } = query;
      if (!isWrite(operation)) return query.query(args);
      const configured = Object.hasOwn(options.models, model) ? options.models[model] : undefined;
      const policy = configured ?? options.defaultCapture;
      if (!configured && !warned.has(model)) {
        warned.add(model);
        console.warn(`[Logbird Prisma] Unclassified model ${model} uses capture policy "${policy?.capture ?? 'skip'}"`);
      }
      if (!policy || policy.capture === 'skip') return query.query(args);
      const scope = scopes.getStore();
      const location = locateTransaction(query);
      const readClient = location.frame?.client ?? client;
      let fields: string[] = [];
      try {
        if (policy.capture === 'full' && !operation.endsWith('Many')) {
          fields = Object.keys(delegate(readClient, model).fields).filter((field) => allowed(policy, field));
        }
      } catch (error) {
        report(options, error);
      }
      let before: PrismaRow | null | undefined;
      if (
        options.readBefore &&
        args.where &&
        location.beforeRead !== 'unavailable' &&
        (operation === 'update' || operation === 'upsert' || operation === 'delete')
      ) {
        try {
          const select = Object.fromEntries([...fields, ...keysFor(policy)].map((field) => [field, true]));
          before = await delegate(readClient, model).findUnique({ where: args.where, select });
        } catch (error) {
          report(options, error);
          if (options.readBefore === true && location.beforeRead === 'transaction') throw error;
        }
      }
      const result = await query.query(args);
      try {
        const event = buildEvent(options, policy, { ...query, operation }, result, before, fields, location.unknown);
        if (event) {
          if (scope?.parentEventId !== undefined) event.context = { parentEventId: scope.parentEventId };
          enqueue(location, () => {
            try {
              const audit = scope?.audit ?? options.audit;
              if (audit) audit(event.action, event);
              else options.client?.track({ actor: options.systemActor ?? { type: 'system', id: 'prisma' }, ...event });
            } catch (error) {
              report(options, error);
            }
          });
        }
      } catch (error) {
        report(options, error);
      }
      return result;
    }

    const extension = {
      name: 'logbird-prisma',
      query: { $allModels: { $allOperations: capture } },
      client: { $transaction: wrapTransaction(transaction) },
    };
    // This extension adds no public methods and preserves the host client's generated model and transaction types.
    return client.$extends(extension as never) as typeof client;
  };
}
