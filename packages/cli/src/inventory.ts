import { extname } from 'node:path';
import { alternatives, type Capture, createEvaluator, createReach, describe, joinPath, type Policy, type Value, WRITES } from './evaluate.ts';
import { createResolver, display, maskSecrets, sourceFiles, type Workspace } from './files.ts';
import { createProgram, isCall, keyOf, lineOf, type Module, type Node, type Scope, walk } from './program.ts';
import { delegateName, type SchemaModel } from './prisma-schema.ts';

export interface Place {
  file: string;
  line: number;
}
type Finding = 'instrumented' | 'missing' | 'unknown' | 'no-writes';
export interface FoundItem {
  id: string;
  kind: 'route' | 'worker' | 'model' | 'gap';
  place?: Place;
  finding: Finding;
  /** Why the item has its finding, one sentence each. */
  notes: string[];
  captures: (Place & { action?: string })[];
}
export interface Inventory {
  routes: (FoundItem & { method: string; path: string })[];
  workers: (FoundItem & { queue: string })[];
  models: FoundItem[];
  /** Places where the application may write in a way this inventory cannot read. */
  gaps: FoundItem[];
  /** `prismaClients` are the clients that no extension of Logbird was seen on. */
  wiring: { capture: Place[]; prismaClients: Place[]; honoApps: Place[]; importExtension: '' | '.js' | '.ts' };
  files: number;
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'ALL']);
const NESTED_WRITES = new Set(['create', 'createMany', 'connectOrCreate', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
const WRITE_SQL = /\b(?:insert\s+into|(?<!for\s+)update|delete\s+from|merge\s+into|truncate)\b/i;

interface Registration {
  app: Node;
  prefix: string;
  module: Module;
  line: number;
  methods: string[];
  paths: (string | undefined)[];
  handlers: Value[];
}
interface WriteSite {
  place: Place;
  nested: boolean;
  /** Undefined: the client could not be identified. Null: a client without the Logbird extension. */
  policy: Policy | null | undefined;
}

/**
 * Lists the writes in an application's source and what each one records, by reading the code. Nothing is imported or run,
 * and nothing here shows that an event was delivered.
 */
export function takeInventory(
  workspace: Workspace,
  folders: string[],
  models: SchemaModel[],
  privacy: { file: string; captures: Map<string, string> },
): Inventory {
  const { root } = workspace;
  const program = createProgram(createResolver(workspace));
  const files = [...new Set(folders.flatMap(sourceFiles))];
  const modules: Module[] = [];
  const gaps = new Map<string, FoundItem>();
  const gap = (id: string, note: string, place?: Place) => {
    if (!gaps.has(id)) gaps.set(id, { id, kind: 'gap', finding: 'unknown', notes: [note], captures: [], place });
  };
  for (const file of files) {
    const module = program.load(file);
    if (module) modules.push(module);
    else gap(`file ${display(root, file)}`, 'The file could not be parsed.');
  }
  const evaluator = createEvaluator(program, modules);
  const { evaluate, member } = evaluator;
  const place = (module: Module, node: Node): Place => ({ file: display(root, module.file), line: lineOf(node) });

  const byDelegate = new Map(models.map((model) => [delegateName(model.name), model]));
  const records = (policy: Policy, delegate: string): boolean | undefined => {
    const name = byDelegate.get(delegate)?.name ?? '';
    if (policy.kind === 'unknown') return undefined;
    // A policy built from another JSON file is not the one this check knows.
    if (policy.kind === 'file' && policy.file !== privacy.file) return undefined;
    const capture = policy.kind === 'file' ? privacy.captures.get(name) : policy.models.get(name);
    if (policy.kind === 'literal' && capture === undefined && policy.models.has(name)) return undefined;
    return capture === 'full' || capture === 'summary';
  };
  const reach = createReach(evaluator, (policy, delegate) => records(policy, delegate) === true);

  const registrations: Registration[] = [];
  const mounts: { parent: Node; path: string; child: Node }[] = [];
  const workers: { module: Module; line: number; queue?: string; processor: Value | undefined }[] = [];
  const writes = new Map<string, WriteSite[]>();
  const honoApps: { id: Node; place: Place }[] = [];
  const wiring: Inventory['wiring'] = { capture: [], prismaClients: [], honoApps: [], importExtension: '' };
  const extensions = { '': 0, '.js': 0, '.ts': 0 };
  const clients: { node: Node; place: Place }[] = [];
  /** What `$extends` is called on, for each call that adds the Logbird extension. */
  const extended: Node[] = [];
  const site = (model: SchemaModel, found: WriteSite) => writes.set(model.name, [...(writes.get(model.name) ?? []), found]);

  /** Writes of other models inside a write's data: `data: { nights: { create: [...] } }`. */
  const nested = (model: SchemaModel, value: Value, at: Place): void => {
    if (value.kind === 'array') {
      for (const index of value.node.elements.keys()) nested(model, member(value, String(index)), at);
      return;
    }
    if (value.kind !== 'object') return;
    for (const property of value.node.properties as Node[]) {
      const name = keyOf(property);
      const target = models.find((item) => item.name === model.fields.find((field) => field.name === name)?.relation);
      const operations = target && name !== undefined ? member(value, name) : undefined;
      if (!target || operations?.kind !== 'object') continue;
      for (const operation of operations.node.properties as Node[]) {
        const key = keyOf(operation);
        if (key === undefined || !NESTED_WRITES.has(key)) continue;
        site(target, { place: at, nested: true, policy: null });
        nested(target, member(operations, key), at);
      }
    }
  };

  const strings = (value: Value): (string | undefined)[] =>
    value.kind === 'array'
      ? (value.node.elements as Node[]).map((_, index) => strings(member(value, String(index)))[0])
      : [value.kind === 'string' ? value.value : undefined];

  const onCall = (module: Module, node: Node, scope: Scope): void => {
    const at = place(module, node);
    const { callee } = node;
    if (node.type === 'NewExpression') {
      const target = evaluate(callee, scope);
      if (target.kind !== 'external') return;
      if (target.name === 'PrismaClient') clients.push({ node, place: at });
      if (target.source === 'bullmq' && target.name === 'Worker') {
        const queue = evaluate(node.arguments[0], scope);
        workers.push({
          module,
          line: at.line,
          queue: queue.kind === 'string' ? queue.value : undefined,
          processor: node.arguments[1] && evaluate(node.arguments[1], scope),
        });
      }
      return;
    }
    if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') return;
    const name: string = callee.computed ? '' : (callee.property.name ?? '');
    const argument = (index: number) => evaluate(node.arguments[index], scope);

    if (/^\$executeRaw(?:Unsafe)?$/.test(name)) return rawSql(module, node);
    if (name === '$extends') {
      if (argument(0).kind === 'extension') extended.push(callee.object);
      return;
    }
    if (WRITES.has(name) && (callee.object.type === 'MemberExpression' || callee.object.type === 'OptionalMemberExpression')) {
      const model = byDelegate.get(callee.object.property.name ?? '');
      // A property with a model's name on a library value, such as a payment client's, is not a Prisma write.
      const targets = alternatives(evaluate(callee.object, scope)).filter((value) => value.kind === 'delegate' || value.kind === 'unknown');
      if (model && targets.length) {
        for (const target of targets)
          site(model, { place: at, nested: false, policy: target.kind === 'delegate' ? (target.policy ?? null) : undefined });
        const options = argument(0);
        for (const key of ['data', 'create', 'update']) if (options.kind === 'object') nested(model, member(options, key), at);
        return;
      }
    }
    if (!/^(?:post|put|patch|delete|all|on|openapi|route|mount|use)$/.test(name)) return;
    const app = alternatives(evaluate(callee.object, scope)).find((value) => value.kind === 'hono');
    if (!app) return;
    const base = { app: app.id, prefix: app.prefix, module, line: at.line };
    const handlers = (from: number) =>
      (node.arguments.slice(from) as Node[]).map((item): Value => {
        const spread = item.type === 'SpreadElement';
        const value = evaluate(spread ? item.argument : item, scope);
        const source = spread ? item.argument : item;
        // A library wrapper such as `createHandlers(async (c) => …)` runs the function it is given.
        if (value.kind !== 'opaque' || !isCall(source)) return value;
        const wrapped = (source.arguments as Node[]).map((inner) => evaluate(inner, scope)).filter((inner) => inner.kind === 'function');
        return wrapped.at(-1) ?? value;
      });
    if (name === 'use') {
      for (const value of node.arguments.flatMap((_: Node, index: number) => alternatives(argument(index))) as Value[]) {
        if (value.kind === 'middleware') wiring.capture.push(at);
      }
    } else if (name === 'route') {
      const path = argument(0);
      const child = argument(1);
      const prefix = joinPath(app.prefix, path.kind === 'string' ? path.value : '<dynamic>');
      if (child.kind === 'hono') mounts.push({ parent: app.id, path: prefix, child: child.id });
      else
        gap(
          `mount ${maskSecrets(prefix)} ${at.file}`,
          `The routes mounted here come from ${describe(node.arguments[1])}, which could not be followed.`,
          at,
        );
    } else if (name === 'mount') {
      const path = argument(0);
      gap(
        `mount ${maskSecrets(joinPath(app.prefix, path.kind === 'string' ? path.value : '<dynamic>'))} ${at.file}`,
        'Another application is mounted here. Its routes are not read.',
        at,
      );
    } else if (name === 'openapi') {
      const [method, path] = [member(argument(0), 'method'), member(argument(0), 'path')];
      const verb = method.kind === 'string' ? method.value.toUpperCase() : undefined;
      if (verb === undefined) gap(`openapi route ${at.file}`, 'The route definition could not be read.', at);
      else if (WRITE_METHODS.has(verb))
        registrations.push({
          ...base,
          methods: [verb],
          paths: [path.kind === 'string' ? path.value.replace(/\{(\w+)\}/g, ':$1') : undefined],
          handlers: handlers(1),
        });
    } else if (name === 'on') {
      const methods = strings(argument(0));
      if (methods.includes(undefined)) gap(`route methods ${at.file}`, 'A route is registered for methods chosen at run time.', at);
      const written = methods.flatMap((method) => (method !== undefined && WRITE_METHODS.has(method.toUpperCase()) ? [method.toUpperCase()] : []));
      if (written.length) registrations.push({ ...base, methods: written, paths: strings(argument(1)), handlers: handlers(2) });
    } else {
      // `app.post(handler)` registers on the path of the previous call, or on every path.
      const first = argument(0);
      const pathless = first.kind === 'function' || node.arguments.length === 1;
      registrations.push({ ...base, methods: [name.toUpperCase()], paths: pathless ? ['*'] : strings(first), handlers: handlers(pathless ? 0 : 1) });
    }
  };
  const rawSql = (module: Module, node: Node) => {
    const at = place(module, node);
    gap(`raw SQL ${at.file}`, 'Raw SQL writes are not captured by @logbird/prisma. Record them with an explicit event.', at);
  };

  for (const module of modules) {
    walk(module.ast, module.root, (node, scope) => {
      if (node.type === 'ImportDeclaration' && node.source.value.startsWith('.')) {
        const extension = extname(node.source.value);
        extensions[extension === '.js' || extension === '.ts' ? extension : '']++;
      }
      if (node.type === 'TaggedTemplateExpression' && node.tag.type === 'MemberExpression') {
        const name = node.tag.property.name;
        const text = node.quasi.quasis.map((quasi: Node) => quasi.value.raw).join(' ');
        if (name === '$executeRaw' || (name === '$queryRaw' && WRITE_SQL.test(text))) rawSql(module, node);
      }
      if (isCall(node)) onCall(module, node, scope);
      const created = node.type === 'NewExpression' ? evaluate(node, scope) : undefined;
      if (created?.kind === 'hono') honoApps.push({ id: created.id, place: place(module, node) });
    });
  }
  // `const base = new PrismaClient()` and `base.$extends(…)` are apart. With one client, there is no other it could be.
  const only = extended.length > 0 && clients.length === 1;
  wiring.prismaClients = only ? [] : clients.filter((client) => !extended.includes(client.node)).map((client) => client.place);
  wiring.honoApps = honoApps.filter((app) => !mounts.some((mount) => mount.child === app.id)).map((app) => app.place);
  wiring.importExtension = (Object.entries(extensions).sort((a, b) => b[1] - a[1])[0]?.[0] ?? '') as '' | '.js' | '.ts';

  const captured = (captures: Capture[]) =>
    captures.map(({ file, line, action }) => ({ file: display(root, file), line, ...(action === undefined ? {} : { action: maskSecrets(action) }) }));
  const assess = (handlers: Value[], context: Value): Pick<FoundItem, 'finding' | 'notes' | 'captures'> => {
    const last = handlers.at(-1);
    const captures: Capture[] = [];
    const unresolved: string[] = [];
    for (const handler of handlers.flatMap(alternatives)) {
      if (handler.kind === 'unknown') unresolved.push(handler.why);
      if (handler.kind !== 'function') continue;
      const found = reach(handler, [context]);
      captures.push(...found.captures);
      unresolved.push(...found.unresolved);
    }
    const contextual = captures.filter((capture) => capture.via === 'context');
    if (contextual.length && contextual.length === captures.length && wiring.capture.length === 0)
      return {
        finding: 'unknown',
        notes: ['It calls c.var.audit, but no app.use(logbird(…)) was found that would set it.'],
        captures: captured(captures),
      };
    if (captures.length) return { finding: 'instrumented', notes: [], captures: captured(captures) };
    if (!last || !alternatives(last).some((value) => value.kind === 'function' || value.kind === 'unknown'))
      unresolved.push('the handler comes from a library or was not found');
    if (unresolved.length) return { finding: 'unknown', notes: unresolved.map((note) => `Not followed: ${note}.`), captures: [] };
    return { finding: 'missing', notes: ['No audit call was found in the handler or the functions it calls.'], captures: [] };
  };

  /** Every full path an app is served under. One that no other app mounts is served as written. */
  const prefixes = (app: Node, seen: Node[] = []): { path: string; root: Node }[] => {
    const parents = mounts.filter((mount) => mount.child === app && !seen.includes(mount.parent));
    if (parents.length === 0) return [{ path: '', root: app }];
    return parents.flatMap((mount) =>
      prefixes(mount.parent, [...seen, app]).map((from) => ({ path: joinPath(from.path, mount.path), root: from.root })),
    );
  };
  const routes = new Map<string, Inventory['routes'][number]>();
  const owners = new Map<string, { app: Node; root: Node }>();
  for (const item of registrations) {
    const result = assess(item.handlers, { kind: 'context' });
    const file = display(root, item.module.file);
    for (const from of prefixes(item.app))
      for (const method of item.methods)
        for (const written of item.paths) {
          const path = maskSecrets(joinPath(joinPath(from.path, item.prefix), written ?? '<dynamic>'));
          let id = `route ${method} ${path}`;
          // Another server of the same application can answer the same path.
          const owner = owners.get(id);
          if (owner && owner.app !== item.app && owner.root !== from.root) id += ` [${file}]`;
          owners.set(id, { app: item.app, root: from.root });
          const before = routes.get(id);
          // Hono runs all handlers registered for a path, so one that records covers the route.
          const order: Finding[] = ['instrumented', 'unknown', 'missing'];
          if (before && order.indexOf(before.finding) <= order.indexOf(result.finding)) continue;
          routes.set(id, { ...result, id, kind: 'route', method, path, place: { file, line: item.line } });
        }
  }

  const found: Inventory['workers'] = [];
  for (const item of workers) {
    const file = display(root, item.module.file);
    const queue = maskSecrets(item.queue ?? '<dynamic>');
    let id = `worker ${queue}`;
    if (item.queue === undefined || found.some((other) => other.id === id)) id += ` [${file}]`;
    for (let copy = 2; found.some((other) => other.id === id); copy++) id = `worker ${queue} [${file} #${copy}]`;
    const sandboxed = item.processor?.kind === 'string' || item.processor?.kind === 'opaque';
    const result = !item.processor
      ? { finding: 'unknown' as const, notes: ['The worker has no processor, so its jobs are taken by hand.'], captures: [] }
      : sandboxed
        ? {
            finding: 'unknown' as const,
            notes: ['The processor is a file, a library value or chosen at run time, so it was not read.'],
            captures: [],
          }
        : assess([item.processor], { kind: 'opaque' });
    found.push({ ...result, id, kind: 'worker', queue, place: { file, line: item.line } });
  }

  const modelItems = models.map((model): FoundItem => {
    const sites = writes.get(model.name) ?? [];
    const by = (test: (write: WriteSite) => boolean) => sites.filter(test).map((write) => `${write.place.file}:${write.place.line}`);
    const notes: string[] = [];
    const note = (list: string[], text: string) => {
      if (list.length) notes.push(`${text}: ${[...new Set(list)].join(', ')}.`);
      return list.length > 0;
    };
    const delegate = delegateName(model.name);
    const missing = [
      note(
        by((write) => !write.nested && write.policy === null),
        'Written through a Prisma client without the Logbird extension',
      ),
      note(
        by((write) => write.nested),
        'Written inside another model’s write, which the extension does not capture',
      ),
      note(
        by((write) => !!write.policy && records(write.policy, delegate) === false),
        'The installed extension does not capture this model',
      ),
    ].some(Boolean);
    const unclear = [
      note(
        by((write) => write.policy === undefined),
        'The Prisma client could not be identified',
      ),
      note(
        by((write) => !!write.policy && records(write.policy, delegate) === undefined),
        'The capture policy of the extension could not be read',
      ),
    ].some(Boolean);
    const finding: Finding = sites.length === 0 ? 'no-writes' : missing ? 'missing' : unclear ? 'unknown' : 'instrumented';
    return { id: `model ${model.name}`, kind: 'model', finding, notes, captures: [], place: { file: display(root, model.file), line: model.line } };
  });

  const order = <T extends FoundItem>(items: Iterable<T>): T[] => [...items].sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    routes: order(routes.values()),
    workers: order(found),
    models: order(modelItems),
    gaps: order(gaps.values()),
    wiring,
    files: files.length,
  };
}
