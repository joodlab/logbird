import {
  ANY,
  type Binding,
  children,
  isCall,
  isFunction,
  keyOf,
  lineOf,
  lookup,
  type Module,
  type Node,
  type Program,
  type Scope,
  walk,
} from './program.ts';

/** The models option of an installed `logbirdPrisma`: read from a literal, taken from a privacy file, or not readable. */
export type Policy = { kind: 'literal'; models: Map<string, string | undefined> } | { kind: 'file'; file: string } | { kind: 'unknown' };

/**
 * What an expression stands for, as far as the source shows it. `opaque` is a library or runtime value: nothing in the
 * application is hidden behind it. `unknown` is application code this analysis could not follow, so nothing may be
 * concluded from it.
 */
export type Value =
  | { kind: 'opaque' }
  | { kind: 'unknown'; why: string }
  | { kind: 'string'; value: string }
  | { kind: 'external'; source: string; name: string }
  | { kind: 'json'; file: string }
  | { kind: 'module'; module: Module }
  | { kind: 'function'; node: Node; scope: Scope; frame?: Frame; self?: Value }
  | { kind: 'class'; node: Node; scope: Scope }
  | { kind: 'instance'; of: Node; scope: Scope }
  | { kind: 'object'; node: Node; scope: Scope; frame?: Frame }
  | { kind: 'array'; node: Node; scope: Scope; frame?: Frame }
  | { kind: 'hono'; id: Node; prefix: string }
  | { kind: 'context' }
  | { kind: 'variables' }
  | { kind: 'middleware' }
  | { kind: 'audit'; via: 'context' | 'direct' }
  | { kind: 'logbird' }
  | { kind: 'track' }
  | { kind: 'extension'; policy: Policy }
  | { kind: 'prisma'; policy?: Policy }
  | { kind: 'delegate'; name: string; policy?: Policy }
  | { kind: 'method'; of: Value; name: string }
  /** One of several values, decided at run time. Each one is followed. */
  | { kind: 'union'; values: Value[] };

/** The arguments of the calls being followed. */
export interface Frame {
  fn: Node;
  args: Value[];
  self?: Value;
  parent?: Frame;
  /** What the expressions of this call came out as. */
  values: Map<Node, Value>;
}

const OPAQUE: Value = { kind: 'opaque' };
const unknown = (why: string): Value => ({ kind: 'unknown', why });
export const alternatives = (value: Value): Value[] => (value.kind === 'union' ? value.values : [value]);

const ids = new WeakMap<object, number>();
let lastId = 0;
const idOf = (object: object): number => {
  let id = ids.get(object);
  if (id === undefined) ids.set(object, (id = ++lastId));
  return id;
};
/** Equal for two values exactly when following one gives the same result as following the other. */
function identity(value: Value, level = 0): string {
  const frame = 'frame' in value ? value.frame : undefined;
  const captured = frame ? `(${level < 3 ? frame.args.map((arg) => identity(arg, level + 1)).join() : idOf(frame)})` : '';
  switch (value.kind) {
    case 'function':
    case 'object':
    case 'array':
      return `${value.kind} ${idOf(value.node)}${captured}`;
    case 'class':
      return `class ${idOf(value.node)}`;
    case 'instance':
      return `instance ${idOf(value.of)}`;
    case 'hono':
      return `hono ${idOf(value.id)} ${value.prefix}`;
    case 'module':
      return `module ${idOf(value.module)}`;
    case 'string':
      return `string ${JSON.stringify(value.value)}`;
    case 'external':
      return `external ${value.source} ${value.name}`;
    case 'json':
      return `json ${value.file}`;
    case 'unknown':
      return `unknown ${value.why}`;
    case 'audit':
      return `audit ${value.via}`;
    case 'prisma':
    case 'extension':
      return `${value.kind} ${value.policy ? idOf(value.policy) : ''}`;
    case 'delegate':
      return `delegate ${value.name} ${value.policy ? idOf(value.policy) : ''}`;
    case 'method':
      return `method ${value.name} ${identity(value.of, level)}`;
    case 'union':
      return `union ${value.values.map((item) => identity(item, level)).join('|')}`;
    default:
      return value.kind;
  }
}
/** The value of an expression that can be any of these. A library value adds nothing when another one is known. */
function either(values: Value[]): Value {
  const distinct = new Map(values.flatMap(alternatives).flatMap((value) => (value.kind === 'opaque' ? [] : [[identity(value), value] as const])));
  const [first, second] = distinct.values();
  if (!first) return OPAQUE;
  if (!second) return first;
  return distinct.size > MAX_ALTERNATIVES ? unknown('it has too many possible values') : { kind: 'union', values: [...distinct.values()] };
}
const HONO = /^(?:hono(?:\/(?:tiny|quick))?|@hono\/zod-openapi)$/;
const ROUTER_METHODS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'options',
  'all',
  'on',
  'use',
  'route',
  'mount',
  'openapi',
  'notFound',
  'onError',
]);
const MAX_DEPTH = 120;
const MAX_CALLS = 40;
const MAX_VISITS = 5000;
const MAX_ALTERNATIVES = 12;
/** Distinct texts a function is followed with. After that its texts count as run-time values. */
const MAX_TEXTS = 40;
/**
 * Passes over the program before it is read for good. Each one starts from what the last one found, for values defined
 * through themselves and for parameters, whose callers have to be known first.
 */
const ROUNDS = 3;

export const joinPath = (base: string, path: string): string => {
  const joined = `/${base}/${path}`.replace(/\/{2,}/g, '/');
  return joined.length > 1 ? joined.replace(/\/$/, '') : joined;
};

/** A call target as written, from names only: literals are left out because they can hold anything. */
export function describe(node: Node | undefined): string {
  if (!node) return 'an expression';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression')
    return `${describe(node.object)}.${node.computed ? '[…]' : (node.property.name ?? node.property.id?.name)}`;
  if (isCall(node)) return `${describe(node.callee)}()`;
  if (node.type === 'AwaitExpression') return describe(node.argument);
  if (node.type === 'TSNonNullExpression' || node.type === 'TSAsExpression' || node.type === 'ParenthesizedExpression')
    return describe(node.expression);
  return 'an expression';
}

export interface Evaluator {
  evaluate(node: Node | null | undefined, scope: Scope, frame?: Frame): Value;
  member(of: Value, name: string): Value;
  carried(value: Value): Value;
}

export function createEvaluator(program: Program, files: readonly Module[]): Evaluator {
  let settled = new WeakMap<Node, Value>();
  /** Results of functions, by function and arguments. */
  let results = new Map<string, Value>();
  let earlier = { settled, results };
  const active = new Set<Node>();
  const texts = new Map<Node, Set<string>>();
  let depth = 0;

  // Every call of every application function, for parameters of functions that are analysed on their own.
  let callers = new Map<Node, { args: Node[]; scope: Scope }[]>();
  let variables = new Map<string, { node: Node; scope: Scope }[]>();
  const index = () => {
    const nextCallers: typeof callers = new Map();
    const nextVariables: typeof variables = new Map();
    for (const module of files) {
      walk(module.ast, module.root, (node, scope) => {
        if (!isCall(node)) return;
        const { callee } = node;
        if (
          callee.type === 'MemberExpression' &&
          callee.property.name === 'set' &&
          node.arguments[0]?.type === 'StringLiteral' &&
          node.arguments[1]
        ) {
          const name = node.arguments[0].value;
          nextVariables.set(name, [...(nextVariables.get(name) ?? []), { node: node.arguments[1], scope }]);
        }
        const target = evaluate(callee, scope);
        const fn =
          target.kind === 'function'
            ? target.node
            : target.kind === 'class'
              ? target.node.body.body.find((item: Node) => item.type === 'ClassMethod' && item.kind === 'constructor')
              : undefined;
        if (fn) nextCallers.set(fn, [...(nextCallers.get(fn) ?? []), { args: node.arguments, scope }]);
      });
    }
    callers = nextCallers;
    variables = nextVariables;
    // Everything evaluated so far may rest on a caller that was not known yet.
    earlier = { settled, results };
    settled = new WeakMap();
    results = new Map();
  };

  const typeName = (annotation: Node | undefined, scope: Scope): { source: string; name: string } | undefined => {
    let type = annotation?.typeAnnotation;
    if (type?.type === 'TSTypeReference') type = type.typeName ?? type.expression;
    if (type?.type !== 'Identifier') return undefined;
    const binding = lookup(scope, type.name);
    return binding?.kind === 'import' ? { source: binding.source ?? '', name: binding.imported ?? '' } : undefined;
  };
  const fromType = (binding: Binding): Value | undefined => {
    const type = typeName(binding.annotation, binding.scope);
    if (!type) return undefined;
    if (type.source === 'hono' && type.name === 'Context') return { kind: 'context' };
    if (HONO.test(type.source) && (type.name === 'Hono' || type.name === 'OpenAPIHono'))
      return { kind: 'hono', id: binding.annotation as Node, prefix: '' };
    if (type.source.startsWith('@logbird/') && (type.name === 'Audit' || type.name === 'TypedAudit')) return { kind: 'audit', via: 'direct' };
    if (type.source === '@logbird/sdk' && type.name === 'Logbird') return { kind: 'logbird' };
    return undefined;
  };

  const parameter = (binding: Binding, frame: Frame | undefined): Value => {
    for (let current = frame; current; current = current.parent) {
      if (current.fn === binding.fn) return current.args[binding.index ?? 0] ?? OPAQUE;
    }
    const typed = fromType(binding);
    if (typed && typed.kind !== 'hono') return typed;
    const callback = binding.scope.module.callbacks.get(binding.fn as Node);
    if (callback) {
      const callee = evaluate(callback.call.callee, callback.scope, frame);
      if (callee.kind === 'method' && callee.of.kind === 'prisma' && callee.name === '$transaction') return callee.of;
      if (callee.kind === 'method' && callee.of.kind === 'hono') return binding.index === 0 ? { kind: 'context' } : OPAQUE;
      if (callee.kind !== 'function' && callee.kind !== 'unknown' && callee.kind !== 'class') return OPAQUE;
    }
    const calls = callers.get(binding.fn as Node) ?? [];
    if (calls.length === 0) return typed ?? unknown(`the "${binding.name}" parameter is supplied by its caller`);
    return either(calls.map(({ args, scope }) => evaluate(args[binding.index ?? 0], scope)));
  };

  const exported = (module: Module, name: string, seen = new Set<Module>()): Value | undefined => {
    if (seen.has(module)) return undefined;
    seen.add(module);
    const entry = module.exports.get(name);
    if (entry?.source !== undefined) return imported(module, entry.source, entry.imported ?? name);
    if (entry?.local !== undefined) return identifier(entry.local, module.root);
    if (entry?.node) return evaluate(entry.node, module.root);
    for (const source of module.stars) {
      const target = program.resolve(module.file, source);
      const next = target.kind === 'file' ? program.load(target.file) : null;
      const found = next ? exported(next, name, seen) : undefined;
      if (found) return found;
    }
    return undefined;
  };
  const imported = (from: Module, source: string, name: string): Value => {
    // Prisma generates its client to a path of the application's choice, which is often not committed.
    if (name === 'PrismaClient' || name === 'Prisma') return { kind: 'external', source: '@prisma/client', name };
    const target = program.resolve(from.file, source);
    if (target.kind === 'package') return { kind: 'external', source, name };
    if (target.kind === 'missing') return unknown(`the import of "${name}" could not be resolved`);
    if (target.file.endsWith('.json')) return { kind: 'json', file: target.file };
    const module = program.load(target.file);
    if (!module) return unknown(`the file that exports "${name}" could not be parsed`);
    if (name === '*') return { kind: 'module', module };
    return exported(module, name) ?? unknown(`the export "${name}" was not found`);
  };

  const identifier = (name: string, scope: Scope, frame?: Frame): Value => {
    const binding = lookup(scope, name);
    if (!binding) return OPAQUE;
    if (binding.kind === 'import') return imported(binding.scope.module, binding.source ?? '', binding.imported ?? '');
    if (binding.kind === 'function')
      return { kind: 'function', node: binding.node as Node, scope: binding.scope, frame: binding.scope.parent ? frame : undefined };
    if (binding.kind === 'class') return { kind: 'class', node: binding.node as Node, scope: binding.scope };
    if (binding.kind === 'param') return binding.path.reduce(member, parameter(binding, frame));
    // A module's own names mean the same in every call, so they are worked out once.
    const inner = binding.scope.parent ? frame : undefined;
    const values = [
      ...(binding.node ? [evaluate(binding.node, binding.scope, inner)] : []),
      ...binding.assigned.map((item) => evaluate(item.node, item.scope, item.scope.parent ? frame : undefined)),
    ];
    return binding.path.reduce(member, either(values));
  };

  const lookups = new Set<string>();
  const inObject = (value: Extract<Value, { kind: 'object' }>, name: string): Value => {
    const key = `${idOf(value.node)} ${name}`;
    // An object that spreads itself: `state = { ...state, open: true }`.
    if (lookups.has(key)) return OPAQUE;
    lookups.add(key);
    try {
      return propertyOf(value, name);
    } finally {
      lookups.delete(key);
    }
  };
  const propertyOf = (value: Extract<Value, { kind: 'object' }>, name: string): Value => {
    if (name === ANY)
      return either(
        (value.node.properties as Node[]).map((property) => (keyOf(property) === undefined ? OPAQUE : inObject(value, keyOf(property) as string))),
      );
    let spread: Value | undefined;
    for (const property of [...value.node.properties].reverse() as Node[]) {
      if (property.type === 'SpreadElement') {
        const found = member(evaluate(property.argument, value.scope, value.frame), name);
        if (found.kind !== 'opaque') spread ??= found;
      } else if (keyOf(property) === name) {
        if (property.type === 'ObjectMethod') return { kind: 'function', node: property, scope: value.scope, frame: value.frame, self: value };
        const found = evaluate(property.value, value.scope, value.frame);
        return found.kind === 'function' ? { ...found, self: value } : found;
      }
    }
    return spread ?? OPAQUE;
  };
  const inClass = (value: Extract<Value, { kind: 'instance' }>, name: string): Value => {
    for (const item of value.of.body.body as Node[]) {
      if (keyOf(item) !== name || item.static) continue;
      if (isFunction(item)) return { kind: 'function', node: item, scope: value.scope, self: value };
      if (item.value) return evaluate(item.value, value.scope, { fn: value.of, args: [], self: value, values: new Map() });
    }
    const constructor = (value.of.body.body as Node[]).find((item) => item.type === 'ClassMethod' && item.kind === 'constructor');
    const inner = constructor && value.scope.module.scopes.get(constructor);
    if (constructor && inner) {
      const parameterProperty = constructor.params.find(
        (item: Node) => item.type === 'TSParameterProperty' && (item.parameter.name ?? item.parameter.left?.name) === name,
      );
      if (parameterProperty) return identifier(name, inner);
      for (const statement of constructor.body.body as Node[]) {
        const assignment =
          statement.type === 'ExpressionStatement' && statement.expression.type === 'AssignmentExpression' ? statement.expression : undefined;
        if (
          assignment?.left.type === 'MemberExpression' &&
          assignment.left.object.type === 'ThisExpression' &&
          keyOf({ ...assignment.left, key: assignment.left.property }) === name
        )
          return evaluate(assignment.right, inner);
      }
    }
    const parent = value.of.superClass && evaluate(value.of.superClass, value.scope);
    if (parent?.kind === 'class') return inClass({ kind: 'instance', of: parent.node, scope: parent.scope }, name);
    return unknown(`"${name}" was not found on the class`);
  };

  const member = (of: Value, name: string): Value => {
    if (of.kind === 'unknown') return of;
    if (of.kind === 'union') return either(of.values.map((value) => member(value, name)));
    if (of.kind === 'object') return inObject(of, name);
    if (of.kind === 'array') {
      if (name === ANY)
        return either(of.node.elements.map((item: Node | null) => (item?.type === 'SpreadElement' ? OPAQUE : evaluate(item, of.scope, of.frame))));
      return /^\d+$/.test(name) ? evaluate(of.node.elements[Number(name)], of.scope, of.frame) : OPAQUE;
    }
    if (of.kind === 'instance') return inClass(of, name);
    if (of.kind === 'json') return of;
    if (of.kind === 'module') return exported(of.module, name) ?? unknown(`the export "${name}" was not found`);
    if (of.kind === 'external' && of.name === '*') return { kind: 'external', source: of.source, name };
    if (of.kind === 'context') return name === 'var' ? { kind: 'variables' } : { kind: 'method', of, name };
    if (of.kind === 'variables') {
      if (name === 'audit') return { kind: 'audit', via: 'context' };
      const set = variables.get(name);
      return set ? either(set.map((item) => evaluate(item.node, item.scope))) : unknown(`c.var.${name} is set outside the scanned source`);
    }
    if (of.kind === 'audit') return name === 'untyped' ? of : OPAQUE;
    if (of.kind === 'logbird') return name === 'track' ? { kind: 'track' } : OPAQUE;
    if (of.kind === 'prisma') return name.startsWith('$') ? { kind: 'method', of, name } : { kind: 'delegate', name, policy: of.policy };
    if (of.kind === 'delegate' || (of.kind === 'hono' && (ROUTER_METHODS.has(name) || name === 'basePath'))) return { kind: 'method', of, name };
    return OPAQUE;
  };

  const policyOf = (options: Value): Policy => {
    const models = member(options, 'models');
    if (models.kind === 'json') return { kind: 'file', file: models.file };
    if (models.kind !== 'object' || models.node.properties.some((item: Node) => item.type === 'SpreadElement')) return { kind: 'unknown' };
    return {
      kind: 'literal',
      models: new Map(
        (models.node.properties as Node[]).flatMap((item) => {
          const name = keyOf(item);
          if (name === undefined) return [];
          const capture = member(member(models, name), 'capture');
          return [[name, capture.kind === 'string' ? capture.value : undefined] as const];
        }),
      ),
    };
  };

  /**
   * An argument as a function sees it. An object or list that holds only data is one more run-time value: which function
   * runs does not depend on it, and following a function again for every such object would never end.
   */
  const carried = (value: Value, level = 0): Value => {
    if (value.kind === 'union') return either(value.values.map((item) => carried(item, level)));
    if (value.kind !== 'object' && value.kind !== 'array') return value;
    const items = (value.kind === 'object' ? value.node.properties : value.node.elements) as (Node | null)[];
    const inert = (item: Node | null): boolean => {
      if (!item) return true;
      const inner = item.type === 'ObjectProperty' ? item.value : item.type === 'SpreadElement' ? item.argument : item;
      return level < 3 && ['opaque', 'string'].includes(carried(evaluate(inner, value.scope, value.frame), level + 1).kind);
    };
    return items.every(inert) ? OPAQUE : value;
  };

  /** What a function can return. */
  const returned = (fn: Extract<Value, { kind: 'function' }>, args: Value[]): Value => {
    const seen = texts.get(fn.node) ?? new Set();
    texts.set(fn.node, seen);
    const passed = args.map((arg) => {
      if (arg.kind !== 'string') return arg;
      if (seen.size < MAX_TEXTS) seen.add(arg.value);
      return seen.has(arg.value) ? arg : OPAQUE;
    });
    const key = `${identity(fn)} ${fn.self ? identity(fn.self) : ''} ${passed.map((arg) => identity(arg)).join()}`;
    const known = results.get(key);
    if (known) return known;
    if (active.has(fn.node)) return earlier.results.get(key) ?? OPAQUE;
    active.add(fn.node);
    try {
      const value = result(fn, passed);
      results.set(key, value);
      return value;
    } finally {
      active.delete(fn.node);
    }
  };
  const result = (fn: Extract<Value, { kind: 'function' }>, args: Value[]): Value => {
    const scope = fn.scope.module.scopes.get(fn.node) ?? fn.scope;
    const frame: Frame = { fn: fn.node, args, self: fn.self, parent: fn.frame, values: new Map() };
    if (fn.node.body.type !== 'BlockStatement') return evaluate(fn.node.body, scope, frame);
    const values: Value[] = [];
    walk(fn.node.body, scope, (node, inner) => {
      if (isFunction(node)) return false;
      if (node.type === 'ReturnStatement' && node.argument) values.push(evaluate(node.argument, inner, frame));
    });
    return either(values);
  };

  const call = (node: Node, scope: Scope, frame?: Frame): Value =>
    either(alternatives(evaluate(node.callee, scope, frame)).map((callee) => callOf(callee, node, scope, frame)));
  const callOf = (callee: Value, node: Node, scope: Scope, frame?: Frame): Value => {
    const argument = (position: number) => evaluate(node.arguments[position], scope, frame);
    if (callee.kind === 'unknown') return callee;
    if (callee.kind === 'external') {
      if (node.type === 'NewExpression') {
        if (HONO.test(callee.source) && (callee.name === 'Hono' || callee.name === 'OpenAPIHono')) return { kind: 'hono', id: node, prefix: '' };
        if (callee.source === '@logbird/sdk' && callee.name === 'Logbird') return { kind: 'logbird' };
        if (callee.name === 'PrismaClient') return { kind: 'prisma' };
        return OPAQUE;
      }
      if (callee.source === '@logbird/hono' && callee.name === 'logbird') return { kind: 'middleware' };
      if (callee.source === '@logbird/prisma' && callee.name === 'logbirdPrisma') return { kind: 'extension', policy: policyOf(argument(0)) };
      if (callee.source === '@logbird/sdk/integration') {
        if (callee.name === 'jobAudit' || callee.name === 'createAudit') return { kind: 'audit', via: 'direct' };
        if (callee.name === 'typedAudit') return argument(0);
      }
      // createRoute() of zod-openapi returns its argument.
      if (callee.source === '@hono/zod-openapi' && callee.name === 'createRoute') return argument(0);
      return OPAQUE;
    }
    if (callee.kind === 'method') {
      const { of, name } = callee;
      if (of.kind === 'hono') {
        if (name !== 'basePath') return of;
        const path = argument(0);
        return { ...of, prefix: joinPath(of.prefix, path.kind === 'string' ? path.value : '<dynamic>') };
      }
      if (of.kind === 'context' && name === 'get') {
        const key = argument(0);
        return key.kind === 'string' ? member({ kind: 'variables' }, key.value) : OPAQUE;
      }
      if (of.kind === 'prisma' && name === '$extends') {
        const extension = argument(0);
        if (extension.kind === 'extension') return { kind: 'prisma', policy: extension.policy };
        return extension.kind === 'unknown' ? extension : of;
      }
      return OPAQUE;
    }
    if (callee.kind === 'class') return node.type === 'NewExpression' ? { kind: 'instance', of: callee.node, scope: callee.scope } : OPAQUE;
    if (callee.kind === 'function') {
      const args = node.arguments.map((item: Node) => carried(evaluate(item, scope, frame))) as Value[];
      // A policy computed from the privacy file is that file's policy.
      return args.find((item) => item.kind === 'json') ?? returned(callee, args);
    }
    return OPAQUE;
  };

  const compute = (node: Node, scope: Scope, frame?: Frame): Value => {
    switch (node.type) {
      case 'StringLiteral':
        return { kind: 'string', value: node.value };
      case 'TemplateLiteral': {
        let value = '';
        for (const [position, quasi] of node.quasis.entries()) {
          value += quasi.value.cooked ?? '';
          if (position === node.expressions.length) break;
          const part = evaluate(node.expressions[position], scope, frame);
          if (part.kind !== 'string') return OPAQUE;
          value += part.value;
        }
        return { kind: 'string', value };
      }
      case 'BooleanLiteral':
        return node.value ? { kind: 'string', value: 'true' } : OPAQUE;
      case 'Identifier':
        return identifier(node.name, scope, frame);
      case 'ThisExpression': {
        for (let current = frame; current; current = current.parent) if (current.self) return current.self;
        return unknown('"this" depends on the caller');
      }
      case 'ObjectExpression':
        return { kind: 'object', node, scope, frame };
      case 'ArrayExpression':
        return { kind: 'array', node, scope, frame };
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
      case 'FunctionDeclaration':
        // The scope map is keyed by the function, so the surrounding scope is its parent.
        return { kind: 'function', node, scope: scope.module.scopes.get(node)?.parent ?? scope, frame };
      case 'ClassExpression':
      case 'ClassDeclaration':
        return { kind: 'class', node, scope };
      case 'AwaitExpression':
        return evaluate(node.argument, scope, frame);
      case 'TSAsExpression':
      case 'TSSatisfiesExpression':
      case 'TSNonNullExpression':
      case 'TSTypeAssertion':
      case 'ParenthesizedExpression':
      case 'TSInstantiationExpression':
        return evaluate(node.expression, scope, frame);
      case 'SequenceExpression':
        return evaluate(node.expressions.at(-1), scope, frame);
      case 'AssignmentExpression':
        return evaluate(node.right, scope, frame);
      case 'LogicalExpression':
        return either([evaluate(node.left, scope, frame), evaluate(node.right, scope, frame)]);
      case 'ConditionalExpression':
        return either([evaluate(node.consequent, scope, frame), evaluate(node.alternate, scope, frame)]);
      case 'MemberExpression':
      case 'OptionalMemberExpression': {
        const of = evaluate(node.object, scope, frame);
        const key = node.computed ? evaluate(node.property, scope, frame) : undefined;
        if (key) {
          if (key.kind === 'string') return member(of, key.value);
          return either(
            alternatives(of).map((value) => {
              if (value.kind === 'object' || value.kind === 'array') return member(value, ANY);
              // Data, or already unknown. On anything else the name decides what runs.
              return ['opaque', 'string', 'json', 'external', 'unknown'].includes(value.kind) ? value : unknown('a property is chosen at run time');
            }),
          );
        }
        return member(of, node.property.name ?? node.property.id?.name ?? '');
      }
      case 'CallExpression':
      case 'OptionalCallExpression':
      case 'NewExpression':
        return call(node, scope, frame);
      default:
        return OPAQUE;
    }
  };

  const evaluate = (node: Node | null | undefined, scope: Scope, frame?: Frame): Value => {
    if (!node) return OPAQUE;
    const values = frame?.values ?? settled;
    const known = values.get(node);
    if (known) return known;
    const before = frame ? undefined : earlier.settled.get(node);
    if (depth >= MAX_DEPTH) return before ?? unknown('the call chain is too deep to follow');
    // What a value defined through itself finds when it gets back here.
    values.set(node, before ?? OPAQUE);
    depth++;
    try {
      const value = compute(node, scope, frame);
      values.set(node, value);
      return value;
    } finally {
      depth--;
    }
  };
  for (let round = 0; round < ROUNDS; round++) index();

  return { evaluate, member, carried };
}

export interface Capture {
  file: string;
  line: number;
  action?: string;
  via: 'context' | 'direct' | 'prisma';
}
export interface Reach {
  captures: Capture[];
  /** Application calls that could not be followed, as written. */
  unresolved: string[];
}

export const WRITES = new Set([
  'create',
  'update',
  'upsert',
  'delete',
  'createMany',
  'updateMany',
  'deleteMany',
  'createManyAndReturn',
  'updateManyAndReturn',
]);

/** Follows a function through the application calls it makes, and lists the audit events it can record. */
export function createReach(evaluator: Evaluator, records: (policy: Policy, delegate: string) => boolean) {
  const { evaluate, member, carried } = evaluator;
  return (start: Extract<Value, { kind: 'function' }>, firstArgs: Value[]): Reach => {
    const captures = new Map<string, Capture>();
    const unresolved = new Set<string>();
    const visited = new Set<string>();

    const follow = (fn: Extract<Value, { kind: 'function' }>, args: Value[], scoped: boolean, level: number): void => {
      // Texts name actions and do not change what runs.
      const signature = `${scoped} ${identity(fn)} ${args.map((arg) => (arg.kind === 'string' ? '' : identity(arg))).join()}`;
      if (visited.has(signature)) return;
      visited.add(signature);
      if (level > MAX_CALLS || visited.size > MAX_VISITS) {
        unresolved.add('a call chain that is too long to follow');
        return;
      }
      const scope = fn.scope.module.scopes.get(fn.node) ?? fn.scope;
      const frame: Frame = { fn: fn.node, args, self: fn.self, parent: fn.frame, values: new Map() };
      visit(fn.node.body, scope, frame, scoped, level);
    };

    const visit = (node: Node, outer: Scope, frame: Frame, scoped: boolean, level: number): void => {
      const scope = outer.module.scopes.get(node) ?? outer;
      // A nested function runs only when something calls it. Those calls are followed where they happen.
      if (isFunction(node) || node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return;
      if (!isCall(node)) {
        for (const child of children(node)) visit(child, scope, frame, scoped, level);
        return;
      }
      const args = node.arguments.map((item: Node) =>
        carried(evaluate(item.type === 'SpreadElement' ? item.argument : item, scope, frame)),
      ) as Value[];
      const record = (via: Capture['via'], action?: Value) => {
        const capture: Capture = { file: scope.module.file, line: lineOf(node), via };
        if (action?.kind === 'string') capture.action = action.value;
        captures.set(`${capture.file}:${node.start}`, capture);
      };
      visit(node.callee, scope, frame, scoped, level);
      for (const item of node.arguments as Node[]) if (!isFunction(item)) visit(item, scope, frame, scoped, level);
      for (const callee of alternatives(evaluate(node.callee, scope, frame))) {
        let inner = scoped;
        if (callee.kind === 'audit') record(callee.via, args[0]);
        else if (callee.kind === 'track') record('direct', member(evaluate(node.arguments[0], scope, frame), 'action'));
        else if (callee.kind === 'method' && callee.of.kind === 'delegate' && scoped && WRITES.has(callee.name)) {
          if (callee.of.policy && records(callee.of.policy, callee.of.name)) record('prisma');
        } else if (callee.kind === 'external' && callee.source === '@logbird/prisma' && callee.name === 'withPrismaAudit') inner = true;
        else if (callee.kind === 'unknown') unresolved.add(`${describe(node.callee)}: ${callee.why}`);

        if (callee.kind === 'function') follow(callee, args, inner, level + 1);
        else if (callee.kind !== 'class') {
          // A library is assumed to run the callbacks it is given. Their parameters come from the library.
          const client = callee.kind === 'method' && callee.of.kind === 'prisma' && callee.name === '$transaction' ? [callee.of] : [];
          for (const arg of args.flatMap(alternatives)) {
            if (arg.kind === 'function') follow(arg, client, inner, level + 1);
            else if (arg.kind === 'object') {
              for (const property of arg.node.properties as Node[]) {
                const name = keyOf(property);
                const value = name === undefined ? undefined : member(arg, name);
                if (value?.kind === 'function') follow(value, [], inner, level + 1);
              }
            }
          }
        }
      }
    };
    follow(start, firstArgs, false, 0);
    return { captures: [...captures.values()], unresolved: [...unresolved] };
  };
}
