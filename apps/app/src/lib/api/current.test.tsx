// @vitest-environment happy-dom
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { parse } from '@babel/parser';
import traverse, { type NodePath } from '@babel/traverse';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { awaiting, current } from './current';
import { keepPreviousInProject } from './queries';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** React Query notifies observers in a batch on the next tick. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('placeholder data is never current', () => {
  it('reads data only when it answers the current key', () => {
    expect(current({ data: 'previous', isPlaceholderData: true })).toBeUndefined();
    expect(current({ data: 'mine', isPlaceholderData: false })).toBe('mine');
    expect(awaiting({ isPending: false, isPlaceholderData: true })).toBe(true);
    expect(awaiting({ isPending: true, isPlaceholderData: false })).toBe(true);
    expect(awaiting({ isPending: false, isPlaceholderData: false })).toBe(false);
  });

  it('a project query switching range shows nothing from the previous range until its own answer arrives', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const answers = new Map<string, (v: string) => void>();
    let switchRange: ((r: string) => void) | undefined;
    function Widget() {
      const [range, setRange] = useState('24h');
      switchRange = setRange;
      const q = useQuery({
        queryKey: ['projects', 'p1', 'overview', range],
        queryFn: () => new Promise<string>((resolve) => answers.set(range, resolve)),
        placeholderData: keepPreviousInProject('p1'),
      });
      return <output>{awaiting(q) ? 'loading' : `${current(q)} · ${range}`}</output>;
    }
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Widget />
        </QueryClientProvider>,
      );
      await settle();
    });
    await act(async () => {
      answers.get('24h')?.('1,204 events');
      await settle();
    });
    expect(host.textContent).toBe('1,204 events · 24h');
    await act(async () => {
      switchRange?.('7d');
      await settle();
    });
    // The 24h answer is still in the query (placeholder), but it must not render under "7d".
    expect(host.textContent).toBe('loading');
    await act(async () => {
      answers.get('7d')?.('8,410 events');
      await settle();
    });
    expect(host.textContent).toBe('8,410 events · 7d');
    act(() => root.unmount());
  });
});

type Node = NodePath['node'];
type Expression = Node | null | undefined;

function unwrap(node: Expression): Expression {
  switch (node?.type) {
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
    case 'TSTypeAssertion':
    case 'ParenthesizedExpression':
      return unwrap(node.expression);
    default:
      return node;
  }
}

const keyOf = (key: Node, computed = false) =>
  key.type === 'StringLiteral' ? key.value : !computed && key.type === 'Identifier' ? key.name : undefined;
const isMember = (node: Expression) => node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : [];
  });
}

// A static list keeps its positions. For a mapped list or a dynamic index any placeholder-enabled item can be read.
type QueryList = { items: boolean[]; dynamic: boolean };
type Origin = 'options' | 'disabled' | 'result' | QueryList | undefined;
type Source = { value: Expression; item?: number | 'any' };
const moduleKey = (path: string) => path.replace(/\.tsx?$/, '');

// A conditional spread can enable a placeholder. It can only turn one off if every branch clears it.
function alternatives(answers: Origin[]): Origin {
  const lists = answers.filter((answer) => typeof answer === 'object');
  if (lists.length) {
    const items: boolean[] = [];
    for (const list of lists) {
      list.items.forEach((enabled, index) => {
        items[index] ||= enabled;
      });
    }
    return { items, dynamic: lists.some((list) => list.dynamic) };
  }
  return answers.find((answer) => answer && answer !== 'disabled') ?? (answers.every((answer) => answer === 'disabled') ? 'disabled' : undefined);
}

/**
 * Follow lexical bindings, direct named imports and the returned values of query factories and wrapper hooks.
 * Only direct reads of result.data (including destructuring) count. current() and shownDimmed() return ordinary values.
 * This is a syntax guard, not flow analysis: it doesn't model assignments, arbitrary argument passing or re-exports.
 */
function analyze(files: Record<string, string>, factories: readonly string[] = []) {
  const bindings = new Map<Node, Node>();
  const values = new Map<Node, Source>();
  const imports = new Map<Node, { module: string; name: string }>();
  const modules = new Map<string, Map<string, Node>>();
  const returns = new Map<Node, Expression[]>();
  const reads: { source: Source; at: Node; file: string; label: string }[] = [];
  for (const [file, src] of Object.entries(files)) {
    const exported = new Map<string, Node>();
    modules.set(moduleKey(file), exported);
    const tree = parse(src, {
      sourceType: 'module',
      allowReturnOutsideFunction: true,
      plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'],
    });
    function bind(pattern: Expression, source: Source, at: Node) {
      if (pattern?.type === 'Identifier') values.set(pattern, source);
      if (pattern?.type === 'ObjectPattern' && pattern.properties.some((p) => p.type === 'ObjectProperty' && keyOf(p.key, p.computed) === 'data')) {
        reads.push({ source, at, file, label: 'destructured data' });
      }
    }
    traverse(tree, {
      ReferencedIdentifier(path) {
        const binding = path.scope.getBinding(path.node.name);
        if (binding) bindings.set(path.node, binding.identifier);
      },
      ImportDeclaration({ node }) {
        const specifier = node.source.value;
        const module = moduleKey(specifier.startsWith('.') ? posix.join(posix.dirname(file), specifier) : specifier.replace(/^@\//, ''));
        for (const s of node.specifiers) {
          if (s.type === 'ImportSpecifier')
            imports.set(s.local, { module, name: s.imported.type === 'Identifier' ? s.imported.name : s.imported.value });
        }
      },
      ExportNamedDeclaration(path) {
        if (!path.node.declaration) return;
        for (const [name, id] of Object.entries(path.getOuterBindingIdentifiers())) exported.set(name, id);
      },
      FunctionDeclaration({ node }) {
        if (node.id) values.set(node.id, { value: node });
      },
      ReturnStatement(path) {
        const fn = path.getFunctionParent()?.node;
        if (fn) {
          const expressions = returns.get(fn) ?? [];
          expressions.push(path.node.argument);
          returns.set(fn, expressions);
        }
      },
      VariableDeclarator({ node }) {
        if (node.id.type === 'ArrayPattern') {
          node.id.elements.forEach((element, item) => bind(element, { value: node.init, item }, node));
        } else bind(node.id, { value: node.init }, node);
      },
      CallExpression({ node }) {
        const callee = unwrap(node.callee);
        const fn = node.arguments[0];
        if (!isMember(callee) || !(fn?.type === 'ArrowFunctionExpression' || fn?.type === 'FunctionExpression')) return;
        const method = keyOf(callee.property, callee.computed);
        const reducer = method === 'reduce' || method === 'reduceRight';
        const item: Source = { value: callee.object, item: 'any' };
        if (reducer && node.arguments.length === 1) bind(fn.params[0], item, fn);
        bind(fn.params[reducer ? 1 : 0], item, fn);
      },
      'MemberExpression|OptionalMemberExpression'({ node }) {
        if (!isMember(node) || keyOf(node.property, node.computed) !== 'data') return;
        const object = unwrap(node.object);
        const label = src.slice(node.object.start!, node.object.end!);
        reads.push({ source: { value: object }, at: node, file, label: `${label}.data` });
      },
    });
  }

  function from({ value, item }: Source): Origin {
    const source = origin(value);
    if (item === undefined) return source;
    if (typeof source !== 'object') return;
    return (item === 'any' || source.dynamic ? source.items.some(Boolean) : source.items[item]) ? 'result' : undefined;
  }
  function returned(fn: Expression): Origin {
    if (!fn) return;
    if (fn.type === 'ArrowFunctionExpression' && fn.body.type !== 'BlockStatement') return origin(fn.body);
    const answers = returns.get(fn);
    if (answers) return alternatives(answers.map(origin));
  }
  function queryItems(list: Extract<Node, { type: 'ArrayExpression' }>): QueryList {
    const items: boolean[] = [];
    let dynamic = false;
    for (const element of list.elements) {
      if (element?.type !== 'SpreadElement') {
        items.push(origin(element) === 'options');
        continue;
      }
      const spread = unwrap(element.argument);
      if (spread?.type === 'ArrayExpression') {
        const nested = queryItems(spread);
        items.push(...nested.items);
        dynamic ||= nested.dynamic;
      } else {
        items.push(origin(spread) === 'options' || (spread?.type === 'CallExpression' && returned(spread.arguments[0]) === 'options'));
        dynamic = true;
      }
    }
    return { items, dynamic };
  }
  function call(node: Extract<Node, { type: 'CallExpression' }>): Origin {
    const callee = unwrap(node.callee);
    const id = callee && bindings.get(callee);
    const imported = id && imports.get(id);
    const name =
      imported?.name ?? (isMember(callee) ? keyOf(callee.property, callee.computed) : !id && callee?.type === 'Identifier' ? callee.name : undefined);
    const options = unwrap(node.arguments[0]);
    if (name === 'queryOptions' || name === 'infiniteQueryOptions') return origin(options);
    if (name === 'useQuery' || name === 'useInfiniteQuery') return origin(options) === 'options' ? 'result' : undefined;
    if (name === 'useQueries' && options?.type === 'ObjectExpression') {
      const prop = options.properties.find((p) => p.type === 'ObjectProperty' && keyOf(p.key, p.computed) === 'queries');
      const list = prop?.type === 'ObjectProperty' ? unwrap(prop.value) : undefined;
      if (list?.type === 'ArrayExpression') return queryItems(list);
      if (list?.type === 'CallExpression') return { items: [returned(list.arguments[0]) === 'options'], dynamic: true };
      return;
    }
    if (name && factories.includes(name)) return 'options';
    const declaration = imported ? modules.get(imported.module)?.get(imported.name) : id;
    if (declaration) return returned(unwrap(values.get(declaration)?.value));
  }
  const origins = new Map<Node, Origin>();
  function origin(value: Expression): Origin {
    const node = unwrap(value);
    if (!node) return;
    if (origins.has(node)) return origins.get(node);
    origins.set(node, undefined); // Stop recursive definitions.
    let result: Origin;
    if (node.type === 'Identifier') {
      const source = values.get(bindings.get(node) ?? node);
      if (source) result = from(source);
    } else if (node.type === 'CallExpression') result = call(node);
    else if (isMember(node) && node.computed) {
      result = from({ value: node.object, item: node.property.type === 'NumericLiteral' ? node.property.value : 'any' });
    } else if (node.type === 'ConditionalExpression') {
      result = alternatives([origin(node.consequent), origin(node.alternate)]);
    } else if (node.type === 'LogicalExpression') {
      result = alternatives([origin(node.left), origin(node.right)]);
    } else if (node.type === 'ObjectExpression') {
      // A later definite override wins, including an explicit placeholderData: undefined.
      for (const p of node.properties) {
        if (p.type === 'SpreadElement') {
          const spread = origin(p.argument);
          if (spread === 'options' || spread === 'disabled') result = spread;
        } else if (keyOf(p.key, p.computed) === 'placeholderData') {
          const v = p.type === 'ObjectProperty' ? unwrap(p.value) : undefined;
          result = v?.type === 'Identifier' && v.name === 'undefined' && !bindings.has(v) ? 'disabled' : 'options';
        }
      }
    }
    origins.set(node, result);
    return result;
  }

  const problems: string[] = [];
  for (const { source, at, file, label } of reads) {
    if (from(source) !== 'result') continue;
    const line = at.loc?.start.line ?? 0;
    const text = files[file]?.split('\n')[line - 1]?.trim();
    problems.push(`${file}: ${label} on line ${line}: ${text}`);
  }
  const queries: string[] = [];
  for (const [name, id] of modules.get('lib/api/queries') ?? []) {
    if (returned(values.get(id)?.value) === 'options') queries.push(name);
  }
  return { problems, queries };
}

export function unguardedReads(src: string, queries: readonly string[], jsx = true): string[] {
  const file = jsx ? 'fixture.tsx' : 'fixture.ts';
  return analyze({ [file]: src }, queries).problems.map((p) => p.slice(file.length + 2));
}

describe('the guard catches direct reads', () => {
  it('combines placeholder positions across alternatives and nested static spreads', () => {
    const src = [
      'const a = useQueries({queries: [plain(), fieldsQuery(), plain()]});',
      'const b = useQueries({queries: [...[fieldsQuery(), ...[plain()]], plain()]});',
      'const list = flag ? a : b;',
      'list[0].data;',
      'list[1].data;',
      'list[2].data;',
      'b[0].data;',
      'b[1].data;',
      'const dynamic = useQueries({queries: items.map(() => fieldsQuery())});',
      '(a || dynamic)[2].data;',
    ].join('\n');
    expect(unguardedReads(src, ['fieldsQuery']).map((p) => p.split(' on line')[0])).toEqual([
      'list[0].data',
      'list[1].data',
      'b[0].data',
      '(a || dynamic)[2].data',
    ]);
  });

  it('tracks the accumulator of a reducer initialized from the list', () => {
    const src = [
      'const list = useQueries({queries: [fieldsQuery(), fieldsQuery()]});',
      'list.reduce((first, next) => first.data || next.data);',
      'list.reduceRight(({ data }, next) => data || next);',
      'list.reduce((acc, q) => acc.data, initial);',
    ].join('\n');
    expect(unguardedReads(src, ['fieldsQuery']).map((p) => p.split(' on line')[0])).toEqual(['first.data', 'next.data', 'destructured data']);
  });

  it('follows aliases of results and imported factories, respecting lexical scope', () => {
    const src = [
      "import { fieldsQuery as options } from '@/lib/api/queries';",
      'const q = useQuery(options(p, r));',
      'const copy = q;',
      'function other() { const q = useQuery(projectQuery(p)); return q.data; }',
      'function plain(copy) { return copy.data; }',
      'return copy.data;',
    ].join('\n');
    expect(unguardedReads(src, ['fieldsQuery'])).toEqual(['copy.data on line 6: return copy.data;']);
  });
  it('tracks queryOptions, conditional spreads and the last explicit placeholder override', () => {
    for (const options of [
      'queryOptions({ ...fieldsQuery(p, r), enabled })',
      '{ ...projectQuery(p), ...(keep && { placeholderData: keepPreviousData }) }',
      '{ placeholderData: undefined, ...fieldsQuery(p, r) }',
      '{ ...fieldsQuery(p, r), ...(clear && { placeholderData: undefined }) }',
    ]) {
      expect(unguardedReads(`useQuery(${options}).data`, ['fieldsQuery']), options).toHaveLength(1);
    }
    const src = 'const clear = { placeholderData: undefined }; useQuery({ ...fieldsQuery(p, r), ...clear }).data;';
    expect(unguardedReads(src, ['fieldsQuery'])).toEqual([]);
    expect(unguardedReads('useQuery({ ...fieldsQuery(p, r), placeholderData: undefined }).data', ['fieldsQuery'])).toEqual([]);
  });
  it('keeps same-named options, results and callback parameters in their own scopes', () => {
    const src = [
      'function fields() { const opts = fieldsQuery(p, r); const q = useQuery(opts); return current(q); }',
      'function project() { const opts = projectQuery(p); const q = useQuery(opts); return q.data; }',
      'const [q] = useQueries({ queries: [fieldsQuery(p, r)] });',
      'items.map((q) => q.data);',
      'q.data;',
    ].join('\n');
    expect(unguardedReads(src, ['fieldsQuery'])).toEqual(['q.data on line 5: q.data;']);
  });
  it('follows destructured list positions and the item parameter of reducers', () => {
    const src = [
      'const lists = useQueries({ queries: [projectQuery(p), fieldsQuery(p, r)] });',
      'const [project, fields] = lists;',
      'project.data;',
      'fields.data;',
      'lists.reduce((acc, q) => acc.data + q.data.length, initial);',
      'lists.reduceRight((n, { data }) => n + data.length, 0);',
    ].join('\n');
    expect(unguardedReads(src, ['fieldsQuery'])).toEqual([
      'fields.data on line 4: fields.data;',
      'q.data on line 5: lists.reduce((acc, q) => acc.data + q.data.length, initial);',
      'destructured data on line 6: lists.reduceRight((n, { data }) => n + data.length, 0);',
    ]);
  });
  it('ignores returns belonging to nested functions in a queries map', () => {
    const src = [
      'const lists = useQueries({ queries: items.map((x) => {',
      '  function keySource() { return fieldsQuery(p, r); }',
      '  return { ...projectQuery(x), queryKey: keySource().queryKey };',
      '}) });',
      'lists.map((q) => q.data);',
    ].join('\n');
    expect(unguardedReads(src, ['fieldsQuery'])).toEqual([]);
  });
  it('flags a second, unguarded query in a file that already uses current()', () => {
    const src = [
      "import { current } from '@/lib/api/current';",
      'const self = useQuery(facetQuery(projectId, "actor", range, q, 1));',
      'const series = useQuery({ ...histogramQuery(projectId, range, q), retry });',
      'const name = current(self)?.values[0]?.label;',
      'const chart = series.data;',
    ].join('\n');
    expect(unguardedReads(src, ['facetQuery', 'histogramQuery'])).toEqual(['series.data on line 5: const chart = series.data;']);
  });
  it('follows options built into a variable first', () => {
    const src = ['const options = fieldsQuery(projectId, range);', 'const fields = useQuery(options);', 'const rows = fields.data?.data ?? [];'].join(
      '\n',
    );
    expect(unguardedReads(src, ['fieldsQuery'])).toHaveLength(1);
  });
  it('flags a read whatever surrounds it: a mention, a branch either way, a comment', () => {
    for (const before of [
      'console.log(!fields.isPlaceholderData);',
      'if (fields.isPlaceholderData) {',
      'if (!fields.isPlaceholderData) {',
      '// placeholder: shown dimmed',
    ]) {
      const src = ['const fields = useQuery(fieldsQuery(p, r));', before, 'render(fields.data);', before.endsWith('{') ? '}' : ''].join('\n');
      expect(unguardedReads(src, ['fieldsQuery']), before).toHaveLength(1);
    }
  });
  it('finds the query anywhere in the options, and destructured data', () => {
    const later = ['const fields = useQuery({ enabled: open, ...fieldsQuery(projectId, range) });', 'return fields.data?.data;'].join('\n');
    expect(unguardedReads(later, ['fieldsQuery'])).toHaveLength(1);
    const multiline = ['const fields = useQuery({', '  enabled: open,', '  ...fieldsQuery(projectId, range),', '});', 'return fields.data;'].join(
      '\n',
    );
    expect(unguardedReads(multiline, ['fieldsQuery'])).toHaveLength(1);
    const options = [
      'const opts = { enabled: open, ...fieldsQuery(projectId, range) };',
      'const fields = useQuery(opts);',
      'return fields.data;',
    ].join('\n');
    expect(unguardedReads(options, ['fieldsQuery'])).toHaveLength(1);
    const destructured = 'const { data } = useQuery({ staleTime: 1, ...fieldsQuery(projectId, range) });';
    expect(unguardedReads(destructured, ['fieldsQuery'])).toHaveLength(1);
  });
  it('treats a call-site placeholderData as placeholder-enabled (the retention preview pattern)', () => {
    const src = [
      'const preview = useQuery({ ...retentionQuery(id, days), enabled, placeholderData: keepPreviousData });',
      'return preview.data?.count;',
    ].join('\n');
    expect(unguardedReads(src, ['fieldsQuery'])).toHaveLength(1);
  });
  it('does not take a value that merely mentions a factory for options', () => {
    const src = [
      'const enabled = !!client.getQueryData(fieldsQuery(p, r).queryKey);',
      'const project = useQuery({ ...projectQuery(p), enabled });',
      'return project.data?.name;',
    ].join('\n');
    expect(unguardedReads(src, ['fieldsQuery'])).toEqual([]);
  });
  it("does not take a factory's query key for options", () => {
    const src = [
      'const key = fieldsQuery(p, r).queryKey;',
      'const project = useQuery({ ...projectQuery(p), enabled: Boolean(key.length) });',
      'return project.data?.name;',
    ].join('\n');
    expect(unguardedReads(src, ['fieldsQuery'])).toEqual([]);
  });
  it('treats a shorthand call-site placeholderData as placeholder-enabled', () => {
    const src = [
      'const placeholderData = keepPreviousData;',
      'const preview = useQuery({ ...retentionQuery(id, days), placeholderData });',
      'return preview.data?.count;',
    ].join('\n');
    expect(unguardedReads(src, [])).toHaveLength(1);
  });
  it('sees a spread through a comment or a line break after the dots', () => {
    const commented = [
      'const opts = { ...fieldsQuery(p, r) /* keep its cache policy */, enabled };',
      'const result = useQuery(opts);',
      'return result.data;',
    ].join('\n');
    expect(unguardedReads(commented, ['fieldsQuery'])).toHaveLength(1);
    const broken = [
      'const opts = {',
      '  ...',
      '    fieldsQuery(p, r),',
      '  enabled,',
      '};',
      'const result = useQuery(opts);',
      'return result.data;',
    ].join('\n');
    expect(unguardedReads(broken, ['fieldsQuery'])).toHaveLength(1);
  });
  it('ignores a parenthesis inside a quoted argument', () => {
    const src = ["const opts = facetQuery(p, 'a)', range, q, 1);", 'const result = useQuery(opts);', 'return result.data;'].join('\n');
    expect(unguardedReads(src, ['facetQuery'])).toHaveLength(1);
  });
  it('does not take a value named placeholderData for the property', () => {
    const src = ['const project = useQuery({ ...projectQuery(p), initialData: placeholderData });', 'return project.data?.name;'].join('\n');
    expect(unguardedReads(src, [])).toEqual([]);
  });
  // Source text under test holds template literals; `$` + `{` keeps the linter from reading them as this file's own.
  const open = '${';
  it('reads code only: strings and comments never count, template expressions do', () => {
    const title = `const title = \`fields: ${open}list.data?.length}\`;`;
    const src = [
      '// const old = useQuery(fieldsQuery(p, r)); old.data',
      'const list = useQuery(fieldsQuery(p, r));',
      'const label = "list.data";',
      title,
    ].join('\n');
    expect(unguardedReads(src, ['fieldsQuery'])).toEqual([`list.data on line 4: ${title}`]);
  });
  it('sees reads next to JSX text, URLs, regex literals and non-null division', () => {
    for (const line of [
      "return <p>Today's fields: {result.data?.length}</p>;",
      'return <p>See https://example.org for {result.data?.length} fields.</p>;',
      "return /'/.test(label) && result.data?.length;",
      'return count! / result.data.total;',
    ]) {
      const src = ['const result = useQuery(fieldsQuery(p, r));', line].join('\n');
      expect(unguardedReads(src, ['fieldsQuery']), line).toEqual([`result.data on line 2: ${line}`]);
    }
  });
  it('does not take JSX text that spells a read for one', () => {
    const src = ['const result = useQuery(fieldsQuery(p, r));', 'return <code>result.data</code>;'].join('\n');
    expect(unguardedReads(src, ['fieldsQuery'])).toEqual([]);
  });
  it('follows a spread of an options variable, and options objects that set placeholderData', () => {
    const spread = [
      'const base = fieldsQuery(p, r);',
      'const options = { ...base, enabled };',
      'const fields = useQuery(options);',
      'return fields.data;',
    ];
    expect(unguardedReads(spread.join('\n'), ['fieldsQuery'])).toHaveLength(1);
    const extracted = [
      'const options = {',
      "  queryKey: ['preview'],",
      '  queryFn: loadPreview,',
      '  placeholderData: keepPreviousData,',
      '};',
      'const preview = useQuery(options);',
      'return preview.data;',
    ].join('\n');
    expect(unguardedReads(extracted, [])).toHaveLength(1);
  });
  it('reads a regex after an arrow and a quoted placeholderData key', () => {
    const arrow = [
      'const opts = {',
      '  select: (data) => /[\'"]/.test(JSON.stringify(data)),',
      '  ...fieldsQuery(p, r),',
      '};',
      'const result = useQuery(opts);',
      'return result.data;',
    ].join('\n');
    expect(unguardedReads(arrow, ['fieldsQuery'])).toHaveLength(1);
    const quoted = [
      "const result = useQuery({ queryKey: ['preview'], queryFn: loadPreview, 'placeholderData': keepPreviousData });",
      'return result.data;',
    ].join('\n');
    expect(unguardedReads(quoted, [])).toHaveLength(1);
  });
  it('flags a result read in the same expression as its hook', () => {
    expect(unguardedReads('const fields = useQuery(fieldsQuery(projectId, range)).data;', ['fieldsQuery'])).toHaveLength(1);
    expect(unguardedReads('const name = useQuery(projectQuery(projectId)).data?.name;', ['fieldsQuery'])).toEqual([]);
  });
  it('reads useQueries results element by element', () => {
    const queries = 'const lists = useQueries({ queries: FIELDS.map((f) => ({ ...suggestQuery(p, f, w), placeholderData: (prev) => prev })) });';
    for (const read of ['const all = lists.map((q) => q.data);', 'const first = lists[0].data;', 'const all = lists.map(({ data }) => data);']) {
      expect(unguardedReads([queries, read].join('\n'), []), read).toHaveLength(1);
    }
    expect(unguardedReads([queries, 'const all = lists.map((q) => shownDimmed(q));'].join('\n'), [])).toEqual([]);
    const plain = 'const lists = useQueries({ queries: FIELDS.map((f) => suggestQuery(p, f, w)) });';
    expect(unguardedReads([plain, 'const all = lists.map((q) => q.data);'].join('\n'), [])).toEqual([]);
  });
  it('flags data destructured from a result later', () => {
    const src = ['const fields = useQuery(fieldsQuery(p, r));', 'const { data, isFetching } = fields;'].join('\n');
    expect(unguardedReads(src, ['fieldsQuery'])).toEqual(['destructured data on line 2: const { data, isFetching } = fields;']);
  });
  it('accepts reads through the helpers', () => {
    const src = [
      'const list = useInfiniteQuery(entityListQuery(p, k));',
      'const rows = shownDimmed(list)?.pages;',
      'const total = current(list)?.pages.length;',
    ].join('\n');
    expect(unguardedReads(src, ['entityListQuery'])).toEqual([]);
  });
});

describe('every consumer of a placeholder-enabled query reads it through current() or shownDimmed()', () => {
  it.each(['', '.ts', '.tsx'])('discovers quoted keys and follows named wrapper imports across files with suffix "%s"', (suffix) => {
    const files = {
      'lib/api/queries.ts': "export const linksQuery = () => queryOptions({ 'placeholderData': keepPreviousData });",
      'lib/invite-links.ts': [
        `import { linksQuery as options } from './api/queries${suffix}';`,
        "import { useQuery as observe } from '@tanstack/react-query';",
        'export function useInviteLinks() { const q = observe(options()); return q; }',
      ].join('\n'),
      'panel.tsx': [
        `import { useInviteLinks as useLinks } from '@/lib/invite-links${suffix}';`,
        'const links = useLinks();',
        'current(links);',
        'links.data;',
      ].join('\n'),
    };
    expect(analyze(files)).toEqual({ queries: ['linksQuery'], problems: ['panel.tsx: links.data on line 4: links.data;'] });
  });
  it('checks all app modules, including consumers that only import a wrapper', () => {
    const root = join(import.meta.dirname, '..', '..');
    const files = Object.fromEntries(sourceFiles(root).map((f) => [relative(root, f).replaceAll('\\', '/'), readFileSync(f, 'utf8')]));
    const { queries, problems } = analyze(files);
    expect(queries).toEqual(
      expect.arrayContaining(['overviewQuery', 'eventsInfiniteQuery', 'histogramQuery', 'facetQuery', 'entityListQuery', 'fieldsQuery']),
    );
    expect(problems).toEqual([]);
  });
});
