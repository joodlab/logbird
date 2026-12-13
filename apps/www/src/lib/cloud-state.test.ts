import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { elements, parsePage, textOf } from './page-dom';
import { quietHrefWarnings, renderPages } from '../test/render-pages';

const PUBLIC_REPO = { WEB_GITHUB_PUBLIC: 'true', WEB_GITHUB_URL: 'https://github.example.test/acme/logbird' };
const CLOUD_OPEN = { ...PUBLIC_REPO, WEB_APP_URL: 'https://site.example.test' };
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, ' ');

describe('Cloud state', () => {
  beforeEach(quietHrefWarnings);
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('with a console URL: no waitlist wording, access requests instead, and sign-in goes to /login', async () => {
    const { staticPages } = await import('./site-map');
    const pages = await renderPages(
      staticPages.map((page) => page.path),
      CLOUD_OPEN,
    );
    const stale = /waitlist|isn't open yet|not open yet|when it opens/i;
    expect(pages.filter(({ html }) => stale.test(text(html))).map(({ path }) => path)).toEqual([]);
    // The header's sign-in link on every page, never the console root (a signed-out `/` is the marketing home).
    expect(pages.every(({ html }) => html.includes('href="https://site.example.test/login"'))).toBe(true);
    expect(pages.some(({ html }) => html.includes('href="https://site.example.test"'))).toBe(false);
    // Every page offers the access request (the header button; legal pages and the 404 have nothing else).
    expect(pages.filter(({ html }) => !text(html).includes('Request access')).map(({ path }) => path)).toEqual([]);
  }, 30_000);

  it('without a console URL: the waitlist, and no sign-in link', async () => {
    const [home, cloud] = await renderPages(['/', '/cloud'], PUBLIC_REPO);
    for (const page of [home, cloud]) {
      expect(text(page?.html ?? '')).toContain('Join the waitlist');
      expect(page?.html).not.toContain('/login');
    }
  }, 15_000);

  it.each([
    { state: 'no releases', releases: [] },
    {
      state: 'unordered releases',
      releases: [
        { version: '1.9.0', date: '2026-11-10', highlights: ['Earlier line.'] },
        { version: '1.10.0', date: '2026-11-20', highlights: ['Newest line.'] },
        { version: '1.9.1', date: '2026-11-25', highlights: ['Later patch.'] },
      ],
    },
  ])(
    'shows matching commands, next steps and image availability with $state',
    async ({ releases }) => {
      vi.stubGlobal('__RELEASES__', releases);
      const [home, self, source, comparison, log] = await renderPages(
        ['/', '/self-hosting', '/open-source', '/compare/retraced', '/changelog'],
        PUBLIC_REPO,
      );
      const notes = [...elements(parsePage(log?.html ?? ''))].filter((node) => node.tag === 'a' && node.attrs.href?.includes('/releases/tag/'));
      expect(home?.html).toContain('href="/self-hosting"');
      expect(text(home?.html ?? '')).not.toMatch(/published images|images on GHCR|git clone/i);
      const html = self?.html ?? '';
      const quickstart = [...elements(parsePage(html))].find((node) => node.attrs.id === 'quickstart');
      if (!quickstart) throw new Error('Missing self-host quickstart');
      const intro = textOf(quickstart).replace(/\s+/g, ' ');
      const commands = [...elements(quickstart)].filter((node) => node.tag === 'pre').map((node) => textOf(node).trim());
      const guide = 'https://github.example.test/acme/logbird/blob/master/docs/';
      expect(html).toContain(`href="${guide}coolify.md"`);
      const repo = 'https://github.example.test/acme/logbird.git logbird';
      if (releases.length) {
        expect(notes.map((link) => link.attrs.href)).toEqual(
          ['1.10.0', '1.9.1', '1.9.0'].map((version) => `${PUBLIC_REPO.WEB_GITHUB_URL}/releases/tag/v${version}`),
        );
        expect(intro).toContain('From clone to your first event.');
        expect(intro).toContain('Compose pulls the four published Logbird role images');
        expect(intro).toContain('Open http://localhost:4600 and sign in');
        expect(commands[0]?.split('\n')[0]).toBe(`git clone --branch v1.10.0 ${repo}`);
        expect(commands[0]).toContain('docker compose pull\ndocker compose up -d --no-build');
        expect(commands[1]).toContain('curl http://localhost:4600/v1/events');
        expect(text(html)).toContain('Compose pulls the published 1.10.0 images for amd64 and arm64 from GHCR.');
        expect(text(html)).toContain('Coolify generates the secrets, pulls the published images');
        expect(text(source?.html ?? '')).toContain('the latest release is 1.10.0, with Docker images on GHCR');
        expect(text(comparison?.html ?? '')).toContain('Docker Compose or Coolify, with published images');
        expect(text(comparison?.html ?? '')).toContain('v1.10.0, 20 Nov 2026; first release v1.9.0, 10 Nov 2026');
      } else {
        expect(notes).toHaveLength(0);
        expect(text(log?.html ?? '')).toContain('Nothing has been released yet.');
        expect(intro).toContain('Nothing has been released yet.');
        expect(intro).toContain('There are no published images yet. Build the four roles from source');
        expect(commands).toHaveLength(1);
        expect(commands[0]?.split('\n')[0]).toBe(`git clone ${repo}`);
        expect(intro).not.toMatch(/--branch|docker compose pull|--no-build/);
        expect(html).toContain(`href="${guide}self-hosting.md#build-from-source"`);
        expect(text(html)).toContain('Coolify generates the secrets, builds the images once you add docker-compose.build.yml');
        expect(text(source?.html ?? '')).toContain('Nothing has been released yet.');
        expect(text(comparison?.html ?? '')).toContain('Docker Compose or Coolify, built from source');
        for (const page of [self, source, comparison])
          expect(text(page?.html ?? '')).not.toMatch(/pulls the published|with published images|images on GHCR/);
      }
    },
    30_000,
  );
});
