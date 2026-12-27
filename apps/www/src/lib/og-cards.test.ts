import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderCard } from '../../scripts/og-cards';
import { ogImageHref, pageMeta } from './seo';
import { getPage, ogWords, siteMap } from './site-map';

const host = 'logbird.example.test';
const comparisons = siteMap.filter((page) => page.ogSlug.startsWith('compare'));

describe('social cards', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('draws every page at 1200×630 with its words and shapes inside the card', async () => {
    for (const page of siteMap) {
      const png = await renderCard(ogWords(page), host);
      expect([png.readUInt32BE(16), png.readUInt32BE(20)], page.ogSlug).toEqual([1200, 630]);
    }
  }, 60_000);

  it('fits the words a public repository changes', async () => {
    vi.resetModules();
    vi.stubEnv('WEB_GITHUB_PUBLIC', 'true');
    vi.stubEnv('WEB_GITHUB_URL', 'https://github.example.test/acme/logbird');
    const shown = await import('./site-map');
    const changed = shown.siteMap.filter((page, index) => {
      const before = siteMap[index];
      return !before || JSON.stringify(ogWords(before)) !== JSON.stringify(ogWords(page));
    });
    expect(changed.length).toBeGreaterThan(0);
    for (const page of changed) await renderCard(ogWords(page), host);
  }, 60_000);

  it('refuses words that would run past their column instead of cutting them', async () => {
    await expect(renderCard({ title: 'Audit logs', description: 'Every word has to be readable. '.repeat(12) }, host)).rejects.toThrow("doesn't fit");
    await expect(renderCard({ title: 'A title that is far too long for a card '.repeat(4), description: 'Short.' }, host)).rejects.toThrow(
      "doesn't fit",
    );
  });

  it('gives the comparisons and the developer guide their own complete card words', () => {
    expect(comparisons).toHaveLength(5);
    for (const page of [...comparisons, getPage('/developers')]) {
      const words = ogWords(page);
      expect(page.ogTitle, page.ogSlug).toBeTruthy();
      expect(words.description, page.ogSlug).toMatch(/^(?:Compare|How|Send) .+\.$/);
      expect(words.description.length, page.ogSlug).toBeLessThanOrEqual(90);
    }
    // The former name is said once, not in both the title and the description.
    const pgstack = ogWords(getPage('/compare/bemi'));
    expect(`${pgstack.title} ${pgstack.description}`.match(/Bemi/g)).toHaveLength(1);
  });

  it("keeps the page's own description in its metadata and versions the card by the card's words", () => {
    const page = getPage('/compare/bemi');
    const { title, description, path, ogSlug } = page;
    expect(pageMeta({ title, description, path })).toContainEqual({ property: 'og:description', content: description });
    const before = ogImageHref(ogSlug);
    const saved = page.ogDescription;
    page.ogDescription = 'Other words.';
    expect(ogImageHref(ogSlug)).not.toBe(before);
    page.ogDescription = saved;
    expect(ogImageHref(ogSlug)).toBe(before);
  });
});
