import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { EntityId, EventInput, Logbird } from '@logbird/sdk';
import type { Audit } from '@logbird/sdk/integration';
import { observeExecution, observeResult } from './execution';
import {
  beforeClient,
  enqueue,
  locateTransaction,
  observeRawControl,
  statementFailed,
  type Transaction,
  type TransactionContext,
  wrapTransaction,
} from './transactions';

export type PrismaRow = Readonly<Record<string, unknown>>;
export type PrismaWrite =
  | 'create'
  | 'update'
  | 'upsert'
  | 'delete'
  | 'createMany'
  | 'updateMany'
  | 'deleteMany'
  | 'createManyAndReturn'
  | 'updateManyAndReturn';
export type PrismaVerb = 'created' | 'updated' | 'deleted';

export interface PrismaCapture {
  capture: 'full' | 'summary' | 'skip';
  /** Defaults to id. Set explicitly for another primary key or a compound primary key. */
  primaryKey?: string | readonly string[];
  /**
   * The column that holds the row's version, such as an integer the application increments. Each recorded change then
   * states the version its write returned. A `select` that leaves the column out states none.
   */
  version?: string;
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
const installedKey = '$logbirdPrismaInstalled';

export function withPrismaAudit<T>(audit: Audit, run: () => T | PromiseLike<T>, context?: { parentEventId?: string }): Promise<T> {
  // Prisma promises start executing only when observed. Assimilate them within the request scope.
  return scopes.run({ audit, parentEventId: context?.parentEventId }, async () => run());
}

interface Query {
  model?: string;
  operation: string;
  args: { where?: PrismaRow; data?: PrismaRow; update?: PrismaRow; create?: PrismaRow };
  query(args: Query['args']): PromiseLike<unknown>;
}

interface Delegate {
  name: string;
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
  createManyAndReturn: 'created',
  updateManyAndReturn: 'updated',
} as const satisfies Record<PrismaWrite, PrismaVerb>;

function isWrite(operation: string): operation is PrismaWrite {
  return Object.hasOwn(verbs, operation);
}

function delegate(client: object, model: string): Delegate {
  const name = model.charAt(0).toLowerCase() + model.slice(1);
  const modelDelegate = (client as Record<string, Delegate>)[name];
  if (modelDelegate?.name !== model) throw new Error(`Logbird Prisma could not find the ${model} delegate`);
  return modelDelegate;
}

function keysFor(policy: PrismaCapture): readonly string[] {
  const key = policy.primaryKey ?? 'id';
  return typeof key === 'string' ? [key] : key;
}

function validateFields(model: string, policy: PrismaCapture): void {
  const keys = keysFor(policy);
  if (keys.length === 0 || new Set(keys).size !== keys.length) {
    throw new Error(`Logbird Prisma ${model} requires a nonempty primary key with distinct components`);
  }
  const fields = policy.fields;
  const hidden = (key: string) => fields?.exclude?.includes(key) || (fields?.values === 'names-only' && (fields.include?.includes(key) ?? true));
  for (const key of keys) {
    if (hidden(key)) throw new Error(`Logbird Prisma field policy for ${model} cannot exclude or mask primary key component "${key}"`);
  }
  if (policy.version !== undefined && hidden(policy.version)) {
    throw new Error(`Logbird Prisma field policy for ${model} cannot exclude or mask version column "${policy.version}"`);
  }
}

function validateModel(client: object, model: string, policy: PrismaCapture): void {
  const { fields } = delegate(client, model);
  if (policy.capture === 'skip') return;
  const names = Object.keys(fields);
  const version = policy.version === undefined ? [] : [policy.version];
  for (const field of [...keysFor(policy), ...version, ...(policy.fields?.include ?? []), ...(policy.fields?.exclude ?? [])]) {
    if (!names.includes(field)) throw new Error(`Logbird Prisma ${model} has no scalar field "${field}"`);
  }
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

function fallbackId(keys: readonly string[], operation: PrismaWrite, args: Query['args']): EntityId | undefined {
  if (operation === 'create') return rowId(keys, args.data);
  const compound = keys.length > 1 ? args.where?.[keys.join('_')] : undefined;
  const whereId = rowId(keys, compound && typeof compound === 'object' ? (compound as PrismaRow) : args.where);
  if (operation === 'delete') return whereId;
  const data = operation === 'upsert' ? args.update : args.data;
  // A key mutation may have changed the identity between the selector and the result.
  const updateId = data && keys.some((key) => Object.hasOwn(data, key)) ? rowId(keys, data) : whereId;
  if (operation === 'upsert' && rowId(keys, args.create) !== updateId) return undefined;
  return updateId;
}

function isBulk(operation: PrismaWrite): boolean {
  return operation.includes('Many');
}

function jsonValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? String(item) : item)));
}

// Preserve one entry per scalar column, including JSON columns with nested data.
function changes(
  fields: string[],
  namesOnly: boolean,
  before: PrismaRow | undefined,
  after: PrismaRow | undefined,
): NonNullable<EventInput['changes']> {
  return fields.flatMap((field) => {
    if (namesOnly) return isDeepStrictEqual(before?.[field], after?.[field]) ? [] : [{ field }];
    const oldValue = jsonValue(before?.[field]);
    const newValue = jsonValue(after?.[field]);
    if (isDeepStrictEqual(oldValue, newValue)) return [];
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

function defaultAction(model: string, verb: string): string {
  const name = model
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  return `${name}.${verb}`;
}

function buildEvent(
  options: LogbirdPrismaOptions,
  policy: PrismaCapture,
  model: string,
  operation: PrismaWrite,
  args: Query['args'],
  result: unknown,
  before: PrismaRow | null | undefined,
  fields: string[],
): EventInput | undefined {
  const bulk = isBulk(operation);
  const count = bulk ? (Array.isArray(result) ? result.length : (result as { count: number }).count) : undefined;
  if (count === 0) return;
  const row = bulk ? undefined : (result as PrismaRow);
  const verb = operation === 'upsert' && before === null ? 'created' : verbs[operation];
  const unknownBranch = operation === 'upsert' && before === undefined;
  const metadata: NonNullable<EventInput['metadata']> = {
    model,
    operation,
    ...(bulk ? { count } : {}),
    ...(unknownBranch ? { upsertBranch: 'unknown' } : {}),
  };
  const event: EventInput = {
    action: options.action?.(model, verb, operation) ?? defaultAction(model, verb),
    occurredAt: new Date().toISOString(),
    outcome: 'success',
    metadata,
  };
  const tenant = options.tenant?.(model, row);
  if (tenant) event.tenant = tenant;
  if (bulk) return event;
  const keys = keysFor(policy);
  const id = rowId(keys, row) ?? fallbackId(keys, operation, args);
  if (id === undefined) metadata.target = 'unknown';
  else event.targets = [{ type: model, id }];
  if (policy.capture === 'full' && !unknownBranch) {
    const deleted = verb === 'deleted';
    const oldRow = deleted ? row : before && id !== undefined && rowId(keys, before) === id ? before : undefined;
    const data = operation === 'upsert' ? args.update : args.data;
    const selected = fields.filter(
      (key) => row && Object.hasOwn(row, key) && (deleted || verb === 'created' || oldRow || (data && Object.hasOwn(data, key))),
    );
    const entries = changes(selected, policy.fields?.values === 'names-only', oldRow, deleted ? undefined : row);
    // Only what this write returned: a deleted row has no version after the change, and a missing column is not guessed.
    const version = deleted || policy.version === undefined ? undefined : entityId(row?.[policy.version]);
    const record = id === undefined ? undefined : { type: model, id, ...(version === undefined ? {} : { version }) };
    if (entries.length) event.changes = record ? entries.map((entry) => ({ ...entry, record })) : entries;
  }
  return event;
}

export function logbirdPrisma(options: LogbirdPrismaOptions): <Client extends { $extends(extension: never): unknown }>(client: Client) => Client {
  for (const [model, policy] of Object.entries(options.models)) validateFields(model, policy);
  if (options.defaultCapture) validateFields('defaultCapture', options.defaultCapture);
  const warned = new Set<string>();

  return (client) => {
    if (Reflect.get(client, installedKey)) throw new Error('Logbird Prisma is already installed on this client');
    for (const [model, policy] of Object.entries(options.models)) validateModel(client, model, policy);
    const extend = client.$extends;
    const owner: TransactionContext = { frames: new Map(), sessionTransaction: false };
    const transaction = (client as typeof client & { $transaction: Transaction }).$transaction;

    async function capture(query: Query): Promise<unknown> {
      const { model, operation, args } = query;
      const location = locateTransaction(owner, query);
      observeRawControl(owner, location, operation, args);
      const execute = async () => {
        try {
          return await query.query(args);
        } catch (error) {
          statementFailed(location);
          throw error;
        }
      };
      if (!model || !isWrite(operation)) return execute();

      const configured = Object.hasOwn(options.models, model) ? options.models[model] : undefined;
      const policy = configured ?? options.defaultCapture;
      if (!configured && !warned.has(model)) {
        warned.add(model);
        try {
          console.warn(`[Logbird Prisma] Unclassified model ${model} uses capture policy "${policy?.capture ?? 'skip'}"`);
        } catch (error) {
          report(options, error);
        }
      }
      if (!policy || policy.capture === 'skip') return execute();
      const scope = scopes.getStore();
      const runInWrite = AsyncLocalStorage.snapshot();
      let fields: string[] = [];
      let before: PrismaRow | null | undefined;
      const prepare = (result: unknown, executionArgs: unknown) => {
        try {
          const effectiveArgs = executionArgs && typeof executionArgs === 'object' ? (executionArgs as Query['args']) : args;
          const event = buildEvent(options, policy, model, operation, effectiveArgs, result, before, fields);
          if (!event) return;
          if (scope?.parentEventId !== undefined) event.context = { parentEventId: scope.parentEventId };
          return (hookRejected: boolean) => {
            enqueue(location, (uncertain) =>
              runInWrite(() => {
                try {
                  const unsettled = uncertain || hookRejected;
                  // This runs once the write's transaction has settled. Rolled-back writes never get here.
                  if (event.changes) {
                    const commit = { state: unsettled ? ('unknown' as const) : ('committed' as const) };
                    event.changes = event.changes.map((change) => ({ ...change, commit }));
                  }
                  if (unsettled) {
                    event.outcome = 'unknown';
                    event.metadata = { ...event.metadata, transaction: 'uncommitted-unknown' };
                  }
                  const audit = scope?.audit ?? options.audit;
                  const delivery = audit
                    ? audit(event.action, event)
                    : options.client?.track({ actor: options.systemActor ?? { type: 'system', id: 'prisma' }, ...event });
                  void Promise.resolve(delivery).catch((error) => report(options, error));
                } catch (error) {
                  report(options, error);
                }
              }),
            );
          };
        } catch (error) {
          report(options, error);
        }
      };
      const observed = observeResult(prepare);
      let readClient = observed ? beforeClient(location, client) : undefined;
      try {
        if (!isBulk(operation)) {
          // Prisma's fields proxy can report own descriptors for absent keys. Enumerate as in validateModel.
          const scalar = Object.keys(delegate(readClient ?? client, model).fields);
          // Shared lists apply to whichever fields exist on this model. Never put a missing key in a strict select.
          if (policy.capture === 'full') fields = scalar.filter((field) => allowed(policy, field));
          if (!configured) {
            const missing = keysFor(policy).find((key) => !scalar.includes(key));
            if (missing) throw new Error(`Logbird Prisma ${model} has no scalar field "${missing}"`);
          }
        }
      } catch (error) {
        readClient = undefined;
        report(options, error);
      }
      const needsBefore = operation === 'upsert' || (operation === 'update' && policy.capture === 'full');
      if (options.readBefore && readClient && args.where && needsBefore) {
        try {
          const select = Object.fromEntries([...fields, ...keysFor(policy)].map((field) => [field, true]));
          before = await delegate(readClient, model).findUnique({ where: args.where, select });
        } catch (error) {
          statementFailed(location);
          report(options, error);
          if (options.readBefore === true && location.kind === 'transaction') throw error;
        }
      }
      const result = await execute();
      if (!observed?.()) prepare(result, args)?.(true);
      return result;
    }

    const extension = {
      name: 'logbird-prisma',
      query: { $allOperations: capture },
      client: {
        [installedKey]: true,
        $transaction: wrapTransaction(owner, transaction, observeExecution),
        $extends(this: object, input: never) {
          const derived = extend.call(this, input);
          if (derived && typeof derived === 'object') observeExecution(derived, owner);
          return derived;
        },
      },
    };
    // This extension adds no public methods and preserves the host client's generated model and transaction types.
    const extended = client.$extends(extension as never) as typeof client;
    observeExecution(extended, owner);
    return extended;
  };
}
