import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parse } from '@babel/parser';
import type { Resolution } from './files.ts';

/** A syntax node. The analysis reads a few dozen node shapes, so children are looked up by name instead of by 200 types. */
export interface Node {
  type: string;
  start: number;
  loc: { start: { line: number } };
  // oxlint-disable-next-line typescript/no-explicit-any -- See above: every read is guarded by a check of `type`.
  [key: string]: any;
}

/** What a name in the source stands for. `path` is the way into the value for a destructured name. */
export interface Binding {
  kind: 'value' | 'param' | 'function' | 'class' | 'import' | 'other';
  name: string;
  scope: Scope;
  node?: Node;
  path: string[];
  fn?: Node;
  index?: number;
  annotation?: Node;
  source?: string;
  imported?: string;
  assigned: { node: Node; scope: Scope }[];
}
export interface Scope {
  module: Module;
  parent?: Scope;
  bindings: Map<string, Binding>;
}
export interface Module {
  file: string;
  root: Scope;
  ast: Node;
  /** Scopes opened by functions, blocks and classes. */
  scopes: Map<Node, Scope>;
  exports: Map<string, { node?: Node; local?: string; source?: string; imported?: string }>;
  stars: string[];
  /** For a function written inline as a call argument: that call. */
  callbacks: Map<Node, { call: Node; scope: Scope; index: number }>;
}

/** The way to any element of a list or property of an object. No name in source code is written like this. */
export const ANY = '[*]';

export type FunctionNode = Node & { params: Node[]; body: Node };
export const isFunction = (node: Node | null | undefined): node is FunctionNode =>
  node?.type === 'ArrowFunctionExpression' ||
  node?.type === 'FunctionExpression' ||
  node?.type === 'FunctionDeclaration' ||
  node?.type === 'ObjectMethod' ||
  node?.type === 'ClassMethod' ||
  node?.type === 'ClassPrivateMethod';
/** Where a call is written: its method name, because a chain of calls starts at its first line for all of them. */
export const lineOf = (node: Node): number => (node.callee?.property ?? node).loc.start.line;
export const isCall = (node: Node): boolean =>
  node.type === 'CallExpression' || node.type === 'OptionalCallExpression' || node.type === 'NewExpression';

const SKIPPED = new Set(['loc', 'extra', 'leadingComments', 'trailingComments', 'innerComments', 'errors', 'tokens', 'comments']);
export function children(node: Node): Node[] {
  const found: Node[] = [];
  for (const key in node) {
    if (SKIPPED.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item.type === 'string') found.push(item);
    } else if (value && typeof value.type === 'string') found.push(value);
  }
  return found;
}

/** Visits a node and its descendants with the scope each one is in. Return false to leave out a node's descendants. */
export function walk(node: Node, scope: Scope, visit: (node: Node, scope: Scope) => boolean | void): void {
  const inner = scope.module.scopes.get(node) ?? scope;
  if (visit(node, inner) === false) return;
  for (const child of children(node)) walk(child, inner, visit);
}

export function keyOf(property: Node): string | undefined {
  const { key } = property;
  if (!property.computed && (key?.type === 'Identifier' || key?.type === 'PrivateName')) return key.name ?? key.id?.name;
  return key?.type === 'StringLiteral' ? key.value : undefined;
}

export function lookup(scope: Scope, name: string): Binding | undefined {
  for (let current: Scope | undefined = scope; current; current = current.parent) {
    const found = current.bindings.get(name);
    if (found) return found;
  }
  return undefined;
}

function parseModule(file: string): Module {
  const ast = parse(readFileSync(file, 'utf8'), {
    sourceType: 'unambiguous',
    errorRecovery: true,
    plugins: [
      ...(/\.[cm]?tsx?$/.test(file) ? (['typescript'] as const) : []),
      ...(/\.(?:[cm]?js|jsx|tsx)$/.test(file) ? (['jsx'] as const) : []),
      'decorators-legacy',
    ],
  }).program as unknown as Node;
  const module = { file, ast, scopes: new Map(), exports: new Map(), stars: [], callbacks: new Map() } as unknown as Module;
  module.root = { module, bindings: new Map() };

  const declare = (scope: Scope, name: string, binding: Partial<Binding> & Pick<Binding, 'kind'>) => {
    if (!scope.bindings.has(name)) scope.bindings.set(name, { name, scope, path: [], assigned: [], ...binding });
  };
  const bind = (scope: Scope, pattern: Node | null, path: string[], base: Partial<Binding> & Pick<Binding, 'kind'>): void => {
    if (pattern?.type === 'Identifier') declare(scope, pattern.name, { ...base, path, annotation: path.length ? undefined : pattern.typeAnnotation });
    else if (pattern?.type === 'AssignmentPattern') bind(scope, pattern.left, path, base);
    else if (pattern?.type === 'TSParameterProperty') bind(scope, pattern.parameter, path, base);
    else if (pattern?.type === 'RestElement') bind(scope, pattern.argument, [...path, '...'], base);
    else if (pattern?.type === 'ArrayPattern')
      for (const [index, item] of pattern.elements.entries()) bind(scope, item, [...path, String(index)], base);
    else if (pattern?.type === 'ObjectPattern')
      for (const property of pattern.properties)
        bind(
          scope,
          property.type === 'RestElement' ? property : property.value,
          property.type === 'RestElement' ? path : [...path, keyOf(property) ?? '...'],
          base,
        );
  };
  const assignments: { name: string; node: Node; scope: Scope }[] = [];

  const build = (node: Node, outer: Scope): void => {
    let scope = outer;
    const open = () => {
      scope = { module, parent: outer, bindings: new Map() };
      module.scopes.set(node, scope);
    };
    if (isFunction(node)) {
      if (node.type === 'FunctionDeclaration' && node.id) declare(outer, node.id.name, { kind: 'function', node });
      open();
      for (const [index, param] of node.params.entries()) bind(scope, param, [], { kind: 'param', fn: node, index });
    } else if (node.type === 'ClassDeclaration' && node.id) declare(outer, node.id.name, { kind: 'class', node });
    else if (/^(?:BlockStatement|For\w*Statement|SwitchStatement|CatchClause|StaticBlock)$/.test(node.type)) open();
    else if (node.type === 'VariableDeclaration') {
      for (const item of node.declarations) bind(scope, item.id, [], { kind: item.init ? 'value' : 'other', node: item.init ?? undefined });
    } else if (node.type === 'ImportDeclaration') {
      for (const item of node.specifiers) {
        const imported =
          item.type === 'ImportDefaultSpecifier'
            ? 'default'
            : item.type === 'ImportNamespaceSpecifier'
              ? '*'
              : (item.imported.name ?? item.imported.value);
        declare(scope, item.local.name, { kind: 'import', source: node.source.value, imported });
      }
    } else if (node.type === 'AssignmentExpression' && node.operator !== '+=' && node.left.type === 'Identifier')
      assignments.push({ name: node.left.name, node: node.right, scope });
    if (node.type === 'ForOfStatement' && node.left.type === 'VariableDeclaration')
      bind(scope, node.left.declarations[0].id, [ANY], { kind: 'value', node: node.right });
    if (isCall(node)) {
      for (const [index, argument] of node.arguments.entries())
        if (isFunction(argument)) module.callbacks.set(argument, { call: node, scope, index });
    }
    for (const child of children(node)) build(child, scope);
  };
  for (const statement of ast.body as Node[]) {
    build(statement, module.root);
    if (statement.type === 'ExportAllDeclaration') {
      if (statement.exported) module.exports.set(statement.exported.name, { source: statement.source.value, imported: '*' });
      else module.stars.push(statement.source.value);
    } else if (statement.type === 'ExportDefaultDeclaration') {
      const { declaration } = statement;
      module.exports.set('default', declaration.id ? { local: declaration.id.name } : { node: declaration });
    } else if (statement.type === 'ExportNamedDeclaration') {
      for (const item of statement.specifiers) {
        if (item.type === 'ExportNamespaceSpecifier') {
          module.exports.set(item.exported.name, { source: statement.source.value, imported: '*' });
          continue;
        }
        const local = item.local.name ?? item.local.value;
        const name = item.exported.name ?? item.exported.value;
        module.exports.set(name, statement.source ? { source: statement.source.value, imported: local } : { local });
      }
      const names = new Map<string, Binding>();
      const { declaration } = statement;
      if (declaration?.type === 'VariableDeclaration') {
        const holder: Scope = { module, bindings: names };
        for (const item of declaration.declarations) bind(holder, item.id, [], { kind: 'other' });
      } else if (declaration?.id) module.exports.set(declaration.id.name, { local: declaration.id.name });
      for (const name of names.keys()) module.exports.set(name, { local: name });
    }
  }
  for (const { name, node, scope } of assignments) lookup(scope, name)?.assigned.push({ node, scope });
  return module;
}

export interface Program {
  /** Null when the file does not parse. */
  load(file: string): Module | null;
  resolve(from: string, specifier: string): Resolution;
}
export function createProgram(resolve: Program['resolve']): Program {
  const modules = new Map<string, Module | null>();
  const resolved = new Map<string, Resolution>();
  return {
    resolve(from, specifier) {
      const key = `${dirname(from)}\n${specifier}`;
      let resolution = resolved.get(key);
      if (!resolution) resolved.set(key, (resolution = resolve(from, specifier)));
      return resolution;
    },
    load(file) {
      let module = modules.get(file);
      if (module === undefined) {
        try {
          module = parseModule(file);
        } catch {
          // The parser's message can quote the source, so the failure is reported by file name alone.
          module = null;
        }
        modules.set(file, module);
      }
      return module;
    },
  };
}
