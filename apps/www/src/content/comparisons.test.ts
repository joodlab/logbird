import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPage } from '../lib/site-map';
import { ACCESSED, type Comparison, comparisons, getComparison, longDate } from './comparisons';

describe('comparisons', () => {
  it.each(comparisons)('$slug cites a listed source for every claim, and lists no unused source', (comparison) => {
    const ids = comparison.sources.map((source) => source.id);
    expect(new Set(ids).size).toBe(ids.length);
    const cited = new Set([
      ...comparison.summarySourceIds,
      ...(comparison.note?.sourceIds ?? []),
      ...comparison.rows.flatMap((row) => row.sourceIds),
    ]);
    for (const id of cited) {
      expect(ids).toContain(id);
    }
    expect(ids.filter((id) => !cited.has(id))).toEqual([]);
  });

  it.each(comparisons)('$slug sources are dated and official https links', (comparison) => {
    for (const source of comparison.sources) {
      expect(source.accessed).toBe(ACCESSED);
      for (const url of [source.url, ...(source.also ?? [])]) {
        expect(new URL(url).protocol).toBe('https:');
      }
    }
  });

  it.each(comparisons)('$slug has a manifest page and no performance numbers', (comparison) => {
    expect(getPage(comparison.path).section).toBe('compare');
    const text = JSON.stringify(comparison);
    expect(text).not.toMatch(/\d\s?(ms|milliseconds|events\/s|req\/s|rps)\b/i);
    expect(text.toLowerCase()).not.toContain(['jo', 'od', 'cms'].join(''));
  });

  it('keeps the facts corrected on 23 December 2026', () => {
    const cell = (slug: Comparison['slug'], label: string) => getComparison(slug).rows.find((row) => row.label === label)?.them;
    // WorkOS: any dates within the retention period, at most 31 days per export; occurred_at is optional.
    expect(cell('workos-audit-logs', 'Export')).toMatch(/at most 31 days, within the organization's retention period/);
    expect(cell('workos-audit-logs', 'Required event fields')).toMatch(/`occurred_at` defaults/);
    // Bemi is PgStack: same address, new name and sources.
    const pgstack = getComparison('bemi');
    expect(pgstack.path).toBe('/compare/bemi');
    expect(pgstack.name).toBe('PgStack Audit');
    for (const { url } of pgstack.sources) expect(new URL(url).hostname).not.toMatch(/(^|\.)bemi\.io$/);
    // Pangea: where the service page and signup lead.
    expect(getComparison('pangea').sources.find((source) => source.id === 'P7')?.url).toMatch(/\/falcon-guardian-aidr\/$/);
  });

  it('formats the access date without locale data', () => {
    expect(longDate('2026-11-07')).toBe('7 November 2026');
  });
});

describe('trust page metadata', () => {
  it.each(['/cloud', '/open-source', '/security', '/compare', ...comparisons.map((comparison) => comparison.path)])(
    '%s has a real description of at most 155 characters',
    (path) => {
      const { description } = getPage(path);
      expect(description).not.toMatch(/being prepared/);
      expect(description.length).toBeLessThanOrEqual(155);
    },
  );
});

describe('source availability (WEB_GITHUB_PUBLIC)', () => {
  const logbirdCells = (rows: { logbird: string }[]) => rows.map((row) => row.logbird).join('\n');
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });
  it('says the source is not open yet while the repository is private', async () => {
    vi.resetModules();
    const { comparisons: current } = await import('./comparisons');
    const { getPage: page } = await import('../lib/site-map');
    const cells = logbirdCells(current.flatMap((comparison) => comparison.rows));
    expect(cells).toContain('MIT; source opens publicly soon');
    expect(cells).toContain('Self-hosted when the source opens (MIT); Logbird Cloud waitlist');
    expect(cells).not.toMatch(/Self-hosted, MIT;|source on GitHub/);
    expect(cells).toMatch(/history views for web pages, React and Vue in the current release\. The history views are not on npm/);
    expect(cells).not.toContain('source checkout');
    expect(page('/open-source').description).toMatch(/opens publicly soon\.$/);
  });
  it('drops every "opens soon" string once the repository is public', async () => {
    vi.resetModules();
    vi.stubEnv('WEB_GITHUB_PUBLIC', 'true');
    vi.stubEnv('WEB_GITHUB_URL', 'https://github.example.test/acme/logbird');
    const { comparisons: current } = await import('./comparisons');
    const { getPage: page, staticPages } = await import('../lib/site-map');
    const { findSourcePhrases, SOURCE_STATE_PHRASES } = await import('../lib/source-state');
    const cells = logbirdCells(current.flatMap((comparison) => comparison.rows));
    expect(cells).not.toMatch(/opens|soon|Planned/);
    const descriptions = staticPages.map((entry) => entry.description).join(' | ');
    expect(findSourcePhrases(cells, SOURCE_STATE_PHRASES)).toEqual([]);
    expect(findSourcePhrases(descriptions, SOURCE_STATE_PHRASES)).toEqual([]);
    expect(cells).toContain('MIT; source on GitHub');
    expect(cells).toMatch(/`@logbird\/embed` is a GitHub Release tarball, not on npm/);
    expect(cells).toContain('Self-hosted, MIT; Logbird Cloud waitlist');
    expect(page('/open-source').description).toBe(
      'The Logbird product is MIT-licensed: API, console, worker, SDK and integrations, in one repository on GitHub.',
    );
  });
});
