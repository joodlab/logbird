import { encodeRecordPair, type FacetResponse, type QueryLang } from '@logbird/contracts';
import { hasPresenceTerm, togglePresenceTerm } from '@/lib/presence-filter';
import { coreField } from '@/lib/query-catalog';
import { canonicalField, fieldTerms, hasTerm, removeTerm, toggleTerm } from '@/lib/query-language';
import { hasSqlPredicate, isColumnPredicate, removeSqlConjuncts, sqlConjuncts, sqlString, toggleSqlPredicate } from '@/lib/sql-language';

/**
 * What a facet row says. The actor and executor facets group by id, so their empty-id bucket holds every event
 * recorded without one (by a name, an email or a type alone, or with no party at all): it reads "No actor ID", never the
 * last name the bucket happened to see, which would credit all of them to one party (#333). Its filter is unchanged:
 * `actor:""` matches exactly that bucket.
 */
export function facetValueLabel(field: string, value: string, label: string): { text: string; placeholder: boolean } {
  if (value === '' && field === 'actor') return { text: 'No actor ID', placeholder: true };
  if (value === '' && field === 'executor') return { text: 'No executor ID', placeholder: true };
  // Support agents sent by name alone share the empty-id bucket too (#409).
  if (value === '' && field === 'impersonator') return { text: 'No support agent ID', placeholder: true };
  return label ? { text: label, placeholder: false } : { text: '(none)', placeholder: true };
}

/** How a facet reads and edits the query, per language. */
interface FacetOps {
  activeCount: (q: string) => number;
  /** The query without this field's own filters (so sibling values keep their counts). */
  without: (q: string) => string;
  included: (q: string, value: string, presence?: boolean) => boolean;
  excluded: (q: string, value: string, presence?: boolean) => boolean;
  toggle: (q: string, value: string, mode: 'include' | 'exclude', presence?: boolean) => string;
}

export function queryOps(field: string): FacetOps {
  const canonical = canonicalField(field);
  return {
    activeCount: (q) => fieldTerms(q).filter((t) => t.field && canonicalField(t.field) === canonical).length,
    without: (q) => removeTerm(q, field),
    included: (q, v) => hasTerm(q, field, v, false),
    excluded: (q, v) => hasTerm(q, field, v, true),
    toggle: (q, v, mode) => toggleTerm(q, field, v, mode),
  };
}

/** SQL mode: `col = 'v'` / `col != 'v'` (arrays: `has(col, 'v')` / `NOT has(col, 'v')`), ANDed at the top level. */
export function sqlOps(field: string): FacetOps {
  const info = coreField(field);
  const column = info?.column ?? field;
  const array = info?.type === 'array';
  const include = (v: string) => (array ? `has(${column}, ${sqlString(v)})` : `${column} = ${sqlString(v)}`);
  const exclude = (v: string) => (array ? `NOT has(${column}, ${sqlString(v)})` : `${column} != ${sqlString(v)}`);
  return {
    activeCount: (q) => sqlConjuncts(q).filter((c) => isColumnPredicate(c, column)).length,
    without: (q) => removeSqlConjuncts(q, (c) => isColumnPredicate(c, column)),
    included: (q, v) => hasSqlPredicate(q, include(v)),
    excluded: (q, v) => hasSqlPredicate(q, exclude(v)),
    toggle: (q, v, mode) => toggleSqlPredicate(q, mode === 'include' ? include(v) : exclude(v), column, mode),
  };
}

/** A presence facet: `*` and its values form one exclusive group in either language (no contradictory queries). */
export function presenceOps(field: string, lang: QueryLang): FacetOps {
  const base = lang === 'sql' ? sqlOps(field) : queryOps(field);
  return {
    ...base,
    included: (q, v, presence) => hasPresenceTerm(q, field, { value: presence ? null : v, negated: false }, lang),
    excluded: (q, v, presence) => hasPresenceTerm(q, field, { value: presence ? null : v, negated: true }, lang),
    toggle: (q, v, mode, presence) => togglePresenceTerm(q, field, presence ? null : v, mode, lang),
  };
}

/**
 * One row per (type, id) record from a `target` facet with `by: target.type`: the value is the encoded record pair a
 * `record:` term takes. The label is the record's name only when the id belongs to one type: the facet's name is per
 * id, so records of different types sharing an id show their id (their type shows beside it) rather than one borrowed
 * name. Rows are ordered by count.
 */
export function recordPairValues(values: FacetResponse['values']): { value: string; label: string; count: number }[] {
  return values
    .flatMap((v) => {
      const groups = v.groups ?? [];
      const label = groups.length === 1 && (v.groupsOtherCount ?? 0) === 0 ? v.label || v.value : v.value;
      return groups.map((g) => ({ value: encodeRecordPair(g.value, v.value), label, count: g.count }));
    })
    .sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
}
