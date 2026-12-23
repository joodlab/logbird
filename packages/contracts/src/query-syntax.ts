import type { QueryErrorDetails } from './query';
import { QUERY_DIALECT_PREFIX } from './query-dialect';
import { isChangePairField, isPairField, readQueryValue, scanBareRecordValue } from './record-selector';

export class QueryError extends Error {
  constructor(
    message: string,
    readonly details: QueryErrorDetails,
  ) {
    super(message);
    this.name = 'QueryError';
  }
}
export const RECORD_HINT = 'Use record:<type>:<id>, for example record:booking:bk_1042';
/** The refusal of a `change.before` / `change.after` value that is not a pair, naming both nearby fields it could mean. */
export const changePairHint = (field: string) =>
  `Use ${field}:<field>:<value>, for example ${field}:status:PUBLISHED, and quote the whole pair when it has spaces or punctuation (${field}:"title:Spring guide"). For a value of any field use ${field.replace('change.', 'changes.')}; for an attribute of this name use attr.${field}`;
const pairHint = (field: string) => (isChangePairField(field) ? changePairHint(field) : RECORD_HINT);
export const QUERY_BYTES = 4096;
export const QUERY_TERMS = 64;
export const QUERY_ATTRIBUTE_PREFIX = 'attr.';
export const MAX_QUERY_BYTES_WITH_ATTRIBUTE_PREFIXES = QUERY_BYTES + QUERY_TERMS * QUERY_ATTRIBUTE_PREFIX.length;
export const isEnrichmentQueryKey = (field: string) => /^(client|geo)\./i.test(field);
export type ParsedQueryToken = { kind: string; value: string; start: number; end: number };
export type QuerySyntaxToken = Omit<ParsedQueryToken, 'kind'> & {
  wildcard?: boolean;
  kind: 'value' | 'regex' | 'AND' | 'OR' | 'NOT' | 'TO' | '(' | ')' | '[' | ']' | '{' | '}' | ':' | '<' | '<=' | '>' | '>=';
};
export function failQuery(reason: QueryErrorDetails['reason'], start: number, end: number, hint: string): never {
  throw new QueryError(reason === 'syntax' ? `Invalid query syntax: ${hint}` : hint, { lang: 'query', reason, start, end, hint });
}
function queryLexer(q: string) {
  let i = 0;
  return (record = false): QuerySyntaxToken | undefined => {
    while (i < q.length && /\s/.test(q[i]!)) i++;
    if (i === q.length) return undefined;
    // Only inspect outside quoted/regex tokens, so literal punctuation stays literal.
    const dialect = QUERY_DIALECT_PREFIX.exec(q.slice(i));
    if (dialect) {
      const text = dialect[1]
        ? `${dialect[2] === '!=' ? '-' : ''}${dialect[1]}:${dialect[3]}`
        : dialect[4]
          ? '-'
          : dialect[5] === '&&'
            ? ' AND '
            : ' OR ';
      throw new QueryError('Use Logbird query syntax', {
        lang: 'query',
        reason: 'syntax',
        start: i,
        end: i + dialect[0].length,
        hint: `Use ${text.trim()}`,
        replacement: {
          start: i,
          end: i + dialect[0].length,
          text: dialect[5] ? `${i && !/\s/.test(q[i - 1]!) ? ' ' : ''}${text.trim()}${q[i + 2] && !/\s/.test(q[i + 2]!) ? ' ' : ''}` : text,
        },
      });
    }
    const start = i,
      c = q[i++]!;
    if ('()[]{}<>'.includes(c) || (!record && c === ':')) {
      const v = (c === '<' || c === '>') && q[i] === '=' ? c + q[i++] : c;
      return { kind: v as QuerySyntaxToken['kind'], value: v, start, end: i };
    }
    if (!record && c === '-' && (start === 0 || /[\s(]/.test(q[start - 1]!))) {
      return { kind: 'NOT', value: c, start, end: i };
    }
    if (c === '"' || c === '/') {
      let value = '',
        closed = false;
      while (i < q.length) {
        const ch = q[i++]!;
        if (ch === c) {
          closed = true;
          break;
        }
        if (ch === '\\' && i < q.length) {
          const next = q[i++]!;
          if (c === '/') value += next === '/' ? next : `\\${next}`;
        } else if (c === '/') value += ch;
      }
      if (!closed) failQuery('syntax', start, i, c === '"' ? 'Unterminated quoted query' : 'Unterminated regex');
      if (c === '/') return { kind: 'regex', value, start, end: i };
      return { kind: 'value', ...readQueryValue(q.slice(start, i)), start, end: i };
    }
    if (record) i = scanBareRecordValue(q, start);
    else while (i < q.length && !/[\s():[\]{}<>]/.test(q[i]!) && !['&&', '||'].includes(q.slice(i, i + 2))) i++;
    const raw = q.slice(start, i);
    return {
      kind: !record && ['AND', 'OR', 'NOT', 'TO'].includes(raw) ? (raw as 'AND' | 'OR' | 'NOT' | 'TO') : 'value',
      ...readQueryValue(raw),
      start,
      end: i,
    };
  };
}
/** Field names use the source spelling when bare, and the decoded value when quoted or delimited. */
export function queryFieldName(raw: string, decoded?: string): string {
  return /^["/]/.test(raw) ? (decoded ?? readQueryValue(raw).value) : raw;
}

type Span = { start: number; end: number };
type FieldValue =
  | { kind: 'value'; token: QuerySyntaxToken }
  | { kind: 'compare'; op: string; token: QuerySyntaxToken }
  | { kind: 'range'; open: string; close: string; lower: QuerySyntaxToken; upper: QuerySyntaxToken }
  | { kind: 'group'; members: QuerySyntaxToken[] }
  | { kind: 'presence'; token: QuerySyntaxToken };

export type QueryAtom = Span &
  (
    | { kind: 'not'; operand: QueryAtom }
    | { kind: 'group'; expression: QueryExpression }
    | { kind: 'field'; field: string; key: QuerySyntaxToken; valueStart: number; value: FieldValue }
    | { kind: 'text'; token: QuerySyntaxToken }
  );

/** Disjunction of conjunctions. Each atom after the first may have an explicit AND. */
export type QueryExpression = { atom: QueryAtom; explicitAnd: boolean }[][];

type QueryFieldAtom = Extract<QueryAtom, { kind: 'field' }>;

export function* queryFieldAtoms(expression: QueryExpression): Generator<QueryFieldAtom> {
  for (const terms of expression) {
    for (const term of terms) {
      let atom = term.atom;
      while (atom.kind === 'not') atom = atom.operand;
      if (atom.kind === 'group') yield* queryFieldAtoms(atom.expression);
      if (atom.kind === 'field') yield atom;
    }
  }
}

/** Prefix a delimited field inside its delimiters, preserving its spelling and escapes. */
function queryFieldPrefixStart(q: string, atom: QueryFieldAtom): number {
  const { start } = atom.value.kind === 'presence' ? atom.value.token : atom.key;
  return q[start] === '"' || q[start] === '/' ? start + 1 : start;
}

/** Whether `q` has a `change.before` or `change.after` term. An unparseable query has none, because it never runs. */
export function usesChangePairs(q: string): boolean {
  try {
    return [...queryFieldAtoms(parseQueryExpression(q))].some(({ field }) => isChangePairField(field));
  } catch (error) {
    if (error instanceof QueryError) return false;
    throw error;
  }
}

/**
 * The same query with `attr.` before each field `isAttribute` names. For queries stored up to 0.6.1, when those names were
 * attributes: it reads `q` by that grammar, so `change.after:a:b` keeps its value `a:b`. Throws `QueryError` for a query
 * that grammar refuses.
 */
export function explicitAttributeQuery(q: string, isAttribute: (field: string) => boolean): string {
  const starts = [...queryFieldAtoms(parseQueryExpression(q, undefined, false))]
    .filter(({ field }) => isAttribute(field))
    .map((atom) => queryFieldPrefixStart(q, atom));
  return starts.reduceRight((text, start) => text.slice(0, start) + QUERY_ATTRIBUTE_PREFIX + text.slice(start), q);
}

/**
 * The filter a stored webhook runs. `changePairFilter` is the text last saved with `change.before` and `change.after` as
 * pairs. Any other text comes from a server without pairs, 0.6.1 or older, where they were attributes.
 */
export function storedWebhookFilter({ filterQuery, changePairFilter }: { filterQuery: string; changePairFilter: string | null }): string {
  return filterQuery === changePairFilter ? filterQuery : explicitAttributeQuery(filterQuery, isChangePairField);
}

/** `changePairs: false` reads `change.before` and `change.after` as ordinary attributes, as 0.6.1 did. */
export function parseQueryExpression(q: string, tokens?: ParsedQueryToken[], changePairs = true): QueryExpression {
  const isPair = (field: string) => isPairField(field) && (changePairs || !isChangePairField(field));
  const bytes = new TextEncoder().encode(q).length;
  const tooLong = () => failQuery('too_complex', 0, q.length, `Query exceeds ${QUERY_BYTES} bytes`);
  if (bytes > MAX_QUERY_BYTES_WITH_ATTRIBUTE_PREFIXES || (bytes > QUERY_BYTES && !q.includes(QUERY_ATTRIBUTE_PREFIX))) tooLong();
  const nextToken = queryLexer(q);
  let buffered: QuerySyntaxToken | undefined;
  let end = 0;
  const peek = (record = false) => {
    buffered ??= nextToken(record);
    return buffered;
  };
  const take = () => {
    const token = buffered;
    buffered = undefined;
    if (token) {
      end = token.end;
      const { kind, value, start } = token;
      tokens?.push({ kind, value, start, end });
    }
    return token;
  };
  const error = (hint: string, t = peek()) => failQuery('syntax', t?.start ?? q.length, t?.end ?? q.length, hint);
  const fieldName = (t: QuerySyntaxToken) => queryFieldName(q.slice(t.start, t.end), t.value);

  /** `pair`: the pair field this value belongs to. Its bare text may hold colons, slashes and stars. */
  function value(joinColons = true, pair?: string): QuerySyntaxToken {
    const t = peek(Boolean(pair));
    if (!t || !['value', 'regex'].includes(t.kind)) return error(pair ? pairHint(pair) : 'Expected value', t);
    take();
    // `change.after:title:"Spring guide"` would otherwise read as an empty value AND the free text "Spring guide".
    if (pair && isChangePairField(pair) && t.end < q.length && !/[\s)&|]/.test(q[t.end]!)) failQuery('syntax', t.start, t.end, pairHint(pair));
    if (joinColons && !pair) {
      let afterColon = false;
      for (let next = peek(); next?.start === t.end; next = peek()) {
        if (next.kind !== ':' && !(afterColon && next.kind === 'value')) break;
        t.value += next.value;
        t.wildcard = next.wildcard;
        t.end = next.end;
        afterColon = next.kind === ':';
        take();
      }
    }
    return t;
  }

  function fieldValue(field: string, depth: number): FieldValue {
    const pair = isPair(field) ? field : undefined;
    const t = peek(Boolean(pair));
    if (!t) return error(pair ? pairHint(pair) : 'Expected field value');
    if (pair && ['>', '>=', '<', '<=', '[', '{'].includes(t.kind)) failQuery('type', t.start, t.end, pairHint(pair));
    if (['>', '>=', '<', '<='].includes(t.kind)) {
      take();
      return { kind: 'compare', op: t.kind, token: value() };
    }
    if (t.kind === '[' || t.kind === '{') {
      take();
      const lower = value();
      if (peek()?.kind !== 'TO') error('Expected TO');
      take();
      const upper = value();
      const close = peek();
      if (!close || ![']', '}'].includes(close.kind)) return error('Expected closing range bracket');
      take();
      return { kind: 'range', open: t.kind, close: close.kind, lower, upper };
    }
    if (t.kind === '(') {
      checkDepth(depth, t);
      take();
      const members = [value(true, pair)];
      while (peek()?.kind === 'OR') {
        take();
        members.push(value(true, pair));
      }
      if (peek()?.kind !== ')') error('Expected closing value group parenthesis');
      take();
      return { kind: 'group', members };
    }
    return { kind: 'value', token: value(true, pair) };
  }

  function checkDepth(depth: number, t: QuerySyntaxToken) {
    if (depth >= 16) failQuery('too_complex', t.start, t.end, 'Query exceeds 16 nesting levels');
  }

  function atom(depth: number): QueryAtom {
    const t = peek();
    if (!t) return error('Expected term');
    const { start } = t;
    if (t.kind === 'NOT') {
      take();
      const operand = atom(depth);
      return { kind: 'not', start, end, operand };
    }
    if (t.kind === '(') {
      checkDepth(depth, t);
      take();
      const expression = disjunction(depth + 1);
      if (peek()?.kind !== ')') error('Expected closing parenthesis');
      take();
      return { kind: 'group', start, end, expression };
    }
    const key = value(false);
    if (peek()?.kind !== ':') return { kind: 'text', start, end, token: key };
    take();
    const field = fieldName(key);
    const valueStart = peek(isPair(field))?.start ?? q.length;
    if (field === '_exists_') {
      const token = value(false);
      return { kind: 'field', start, end, field: fieldName(token), key, valueStart, value: { kind: 'presence', token } };
    }
    const term = fieldValue(field, depth);
    return { kind: 'field', start, end, field, key, valueStart, value: term };
  }

  function conjunction(depth: number) {
    const parts = [{ atom: atom(depth), explicitAnd: false }];
    while (peek() && !['OR', ')'].includes(peek()?.kind ?? '')) {
      const explicitAnd = peek()?.kind === 'AND';
      if (explicitAnd) take();
      parts.push({ atom: atom(depth), explicitAnd });
    }
    return parts;
  }

  function disjunction(depth: number): QueryExpression {
    const parts = [conjunction(depth)];
    while (peek()?.kind === 'OR') {
      take();
      parts.push(conjunction(depth));
    }
    return parts;
  }

  const expression = peek() ? disjunction(0) : [];
  if (peek()) error('Unexpected token');
  if (bytes > QUERY_BYTES) {
    // Stored queries can grow only by literal prefixes on names that used to be attributes.
    let originalBytes = bytes;
    for (const atom of queryFieldAtoms(expression)) {
      const key = atom.field.slice(QUERY_ATTRIBUTE_PREFIX.length);
      if (q.startsWith(QUERY_ATTRIBUTE_PREFIX, queryFieldPrefixStart(q, atom)) && (isEnrichmentQueryKey(key) || isChangePairField(key)))
        originalBytes -= QUERY_ATTRIBUTE_PREFIX.length;
    }
    if (originalBytes > QUERY_BYTES) tooLong();
  }
  return expression;
}
