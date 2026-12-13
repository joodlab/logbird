import { parseQueryExpression } from '@logbird/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activityChip, activityFreeText, activityQuery, queryMeaning, toggleActivityChip } from './activity-search';
import { createSearchCommitter } from './search-committer';

const roundTrip = (q: string) => activityQuery(activityChip(q), activityFreeText(q));

describe('workspace activity chips (#226)', () => {
  it('only a positive, top-level, catalogued category is a chip; everything else stays as written', () => {
    for (const q of [
      '-category:auth',
      'NOT category:auth',
      '- category:auth',
      'NOT (category:auth)',
      'category:auth OR category:member',
      '(category:auth revoked)',
      'category:unknown',
      'category:auth*',
      // #220: a negated group, a dash after `)`, and terms inside a quoted value are never a chip.
      'NOT (category:auth revoked)',
      '-(category:auth)',
      '(revoked)-category:auth',
      'description:"category:auth"',
      '(action:x)-/a"b"category:auth tail/',
    ]) {
      expect(activityChip(q), q).toBeUndefined();
      expect(activityFreeText(q), q).toBe(q);
      expect(roundTrip(q), q).toBe(q);
    }
  });

  it('splits a chip from the rest and builds the same query back, keeping quoted spacing', () => {
    for (const q of [
      'category:api_key',
      'category:api_key revoked',
      'category:member -category:auth',
      'revoked',
      'category:member actor.name:"Nadia  Example"',
      // #220: quoted attribute keys and negated groups come back exactly as written.
      'category:auth "attr.ticket status":open',
      'category:auth NOT (actor:qa-user-1 OR "attr.ticket status":closed)',
      'category:auth (revoked)-action:x',
    ]) {
      expect(roundTrip(q), q).toBe(q);
    }
    expect(activityChip('category:member -category:auth')).toBe('member');
    expect(activityFreeText('category:member -category:auth')).toBe('-category:auth');
    expect(activityFreeText('category:member actor.name:"Nadia  Example"')).toBe('actor.name:"Nadia  Example"');
  });

  it('toggles a chip without touching other terms', () => {
    expect(toggleActivityChip('-category:auth', 'api_key')).toBe('category:api_key -category:auth');
    expect(toggleActivityChip('category:api_key -category:auth', 'api_key')).toBe('-category:auth');
    expect(toggleActivityChip('category:api_key revoked', 'member')).toBe('category:member revoked');
    // A compound filter is not a chip: selecting one ANDs it with the whole filter.
    expect(toggleActivityChip('category:auth OR category:member', 'auth')).toBe('category:auth (category:auth OR category:member)');
    // An explicit AND goes with the chip's term.
    expect(toggleActivityChip('revoked AND category:auth', 'auth')).toBe('revoked');
    expect(toggleActivityChip('category:auth AND revoked', 'auth')).toBe('revoked');
    expect(activityFreeText('revoked AND category:auth AND -category:member')).toBe('revoked AND -category:member');
  });

  it('a toggle changes exactly that one chip: the same terms, negations and grouping otherwise, whatever the order', () => {
    for (const [q, value, expected] of [
      // [query, chip clicked, the original with only that chip changed]
      ['revoked AND "category":auth', 'member', 'revoked AND category:member'],
      ['revoked AND "category":auth', 'auth', 'revoked'],
      ['category:api_key -category:auth (actor:a OR actor:b)', 'member', 'category:member -category:auth (actor:a OR actor:b)'],
      ['NOT (actor:a action:x) category:member', 'auth', 'NOT (actor:a action:x) category:auth'],
      ['category:member "attr.ticket status":open', 'member', '"attr.ticket status":open'],
      ['-category:auth', 'api_key', '-category:auth category:api_key'],
    ] as const) {
      const toggled = toggleActivityChip(q, value);
      expect(queryMeaning(toggled), `${q} → ${toggled}`).toBe(queryMeaning(expected));
      expect(queryMeaning(toggled)).not.toBeNull();
      // And the same Boolean shape: AND inside a branch, OR between branches, negation where it was.
      expect(booleanShape(toggled), `${q} → ${toggled}`).toBe(booleanShape(expected));
    }
  });
});

/** A query's Boolean shape from the server's parse, order-insensitive: OR of ANDs, groups and NOT kept as they are. */
function booleanShape(q: string): string {
  type Atom = ReturnType<typeof parseQueryExpression>[number][number]['atom'];
  const atom = (node: Atom): unknown => {
    if (node.kind === 'not') return ['not', atom(node.operand)];
    if (node.kind === 'group') return ['group', or(node.expression)];
    return node.kind === 'text' ? ['t', node.token.kind, node.token.value] : ['f', node.field, node.value];
  };
  const or = (expression: ReturnType<typeof parseQueryExpression>) =>
    expression
      .map((branch) =>
        branch.map((part) => JSON.stringify(atom(part.atom), (k, v) => (['start', 'end', 'valueStart', 'key'].includes(k) ? undefined : v))).sort(),
      )
      .map((b) => JSON.stringify(b))
      .sort();
  return JSON.stringify(or(parseQueryExpression(q)));
}

it.each(['=booked', '!=booked', '=مسافر', '=booked actor:a'])('keeps %s as separate terms when a chip changes (#298)', (text) => {
  const selected = toggleActivityChip(text, 'auth');
  expect(booleanShape(selected)).toBe(booleanShape(`${text} category:auth`));
  expect(activityChip(selected)).toBe('auth');
  expect(activityFreeText(selected)).toBe(text);
  expect(roundTrip(selected)).toBe(selected);
  const switched = toggleActivityChip(selected, 'member');
  expect(activityChip(switched)).toBe('member');
  expect(toggleActivityChip(switched, 'member')).toBe(text);
});

describe('search committer', () => {
  afterEach(() => vi.useRealTimers());
  // History entries by index: the page's own writes replace the current entry; Back/Forward and pushes move.
  const setup = () => {
    vi.useFakeTimers();
    let entry = 1;
    const commits: string[] = [];
    const committer = createSearchCommitter({ wait: 250, entry: () => `${entry}`, commit: (t) => commits.push(t) });
    return {
      committer,
      commits,
      moveTo: (e: number) => {
        entry = e;
      },
    };
  };

  it('commits after the pause, once, with the last text', () => {
    const { committer, commits } = setup();
    committer.edit('a');
    vi.advanceTimersByTime(100);
    committer.edit('ab');
    vi.advanceTimersByTime(249);
    expect(commits).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(commits).toEqual(['ab']);
  });

  it('drops the edit when the reader moved to another entry (Back to no q, Back to the same q with another range)', () => {
    const { committer, commits, moveTo } = setup();
    committer.edit('abc');
    moveTo(0); // Back
    vi.advanceTimersByTime(300);
    expect(commits).toEqual([]);
    moveTo(2); // a pushed entry: same q, another range
    committer.edit('x');
    moveTo(1); // Back again before the write
    vi.advanceTimersByTime(300);
    expect(commits).toEqual([]);
  });

  it('drops an edit when a new entry is pushed while it is pending (a range picked in the header)', () => {
    const { committer, commits, moveTo } = setup();
    committer.edit('revoked');
    moveTo(2); // pushed during the edit
    vi.advanceTimersByTime(300);
    expect(commits).toEqual([]);
  });

  it('keeps an edit through a replace on the same entry (opening an event)', () => {
    const { committer, commits } = setup();
    committer.edit('revoked');
    // `ev` replaces the current entry: same index
    vi.advanceTimersByTime(300);
    expect(commits).toEqual(['revoked']);
  });

  it('keeps typing across its own write: an edit begun before the previous write lands still commits', () => {
    const { committer, commits } = setup();
    committer.edit('rev');
    vi.advanceTimersByTime(250); // the write for "rev" replaces the current entry (same index)
    committer.edit('revoked'); // typed before the router reflects that write
    vi.advanceTimersByTime(250);
    expect(commits).toEqual(['rev', 'revoked']);
  });

  it('commits text equal to a previous edit again (paste after Back)', () => {
    const { committer, commits, moveTo } = setup();
    committer.edit('revoked');
    vi.advanceTimersByTime(300);
    moveTo(0);
    committer.edit('revoked');
    vi.advanceTimersByTime(300);
    expect(commits).toEqual(['revoked', 'revoked']);
  });

  it('hands pending text to a chip click and cancels its write', () => {
    const { committer, commits } = setup();
    committer.edit('revoked');
    expect(committer.takePending()).toBe('revoked');
    vi.advanceTimersByTime(300);
    expect(commits).toEqual([]);
    expect(committer.pending).toBeUndefined();
  });
});
