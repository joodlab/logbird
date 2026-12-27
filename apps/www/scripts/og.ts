import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { loadPublicEnv } from './public-env';

/**
 * OG cards: the renderer (og-cards.ts) imports the site map and the home words, whose text depends on the WEB_* values.
 * Those modules read process.env when they load, so the build's resolved values (.env files included, the same ones the
 * bundle gets) are applied first, and only then is the renderer loaded. seo.ts versions each card from the same words.
 */
for (const [key, value] of Object.entries(loadPublicEnv())) {
  if (value !== undefined) process.env[key] = value;
}
const [{ renderCard }, { ogWords, siteMap }, { SITE_URL }] = await Promise.all([
  import('./og-cards'),
  import('../src/lib/site-map'),
  import('../src/env'),
]);
const { host } = new URL(SITE_URL);
console.log(`og: cards for ${host}`);
await mkdir('public/og', { recursive: true });
for (const page of siteMap) await writeFile(`public/og/${page.ogSlug}.png`, await renderCard(ogWords(page), host));
await mkdir('.tmp', { recursive: true });
await copyFile('public/og/home.png', '.tmp/og-home.png');
console.log(`Rendered ${siteMap.length} OG images.`);
