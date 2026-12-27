// Installs the packed packages whose peers are optional (and @logbird/investigation, which has none) into an empty
// application without those peers, and uses them. Offline: the four tarballs need nothing from the registry.
//   node tests/npm-consumer/no-peers.mjs <folder with the .tgz files>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PACKAGES = ['embed', 'investigation', 'outbox', 'sdk'];
const packed = process.argv[2];
const app = mkdtempSync(join(tmpdir(), 'logbird-no-peers-'));
try {
  mkdirSync(join(app, 'vendor'));
  const tarballs = PACKAGES.map((name) => {
    const found = readdirSync(packed).filter((file) => new RegExp(`^logbird-${name}-\\d.*\\.tgz$`).test(file));
    assert.equal(found.length, 1, `one logbird-${name} tarball in ${packed}`);
    copyFileSync(join(packed, found[0]), join(app, 'vendor', found[0]));
    return `./vendor/${found[0]}`;
  });
  writeFileSync(join(app, 'package.json'), '{ "private": true, "type": "module" }\n');
  // npm is a .cmd shim on Windows; the tarball names hold no character a shell reads.
  const options = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund'];
  execFileSync('npm', ['install', ...options, ...tarballs], { cwd: app, stdio: 'inherit', shell: process.platform === 'win32' });
  const modules = join(app, 'node_modules');
  assert.deepEqual(
    readdirSync(modules).filter((name) => !name.startsWith('.')),
    ['@logbird'],
  );
  assert.deepEqual(readdirSync(join(modules, '@logbird')).sort(), PACKAGES);

  writeFileSync(
    join(app, 'check.mjs'),
    `import assert from 'node:assert/strict';
const { eventPreparer } = await import('@logbird/sdk/delivery');
assert.equal(eventPreparer()({ id: 'evt_1', action: 'booking.updated' }).id, 'evt_1');
const { outboxSchemaSql } = await import('@logbird/outbox');
assert.match(outboxSchemaSql(), /CREATE TABLE/);
for (const entry of ['', '/collect', '/recovery']) await import('@logbird/investigation' + entry);
const { createViewerClient } = await import('@logbird/embed');
assert.equal(createViewerClient({ endpoint: 'https://audit.example.invalid', getToken: () => assert.fail() }).scope(), null);
for (const entry of ['/dom', '/server']) await import('@logbird/embed' + entry);
for (const [entry, peer] of [['@logbird/outbox/bullmq', 'bullmq'], ['@logbird/embed/react', 'react'], ['@logbird/embed/vue', 'vue']])
  await assert.rejects(import(entry), (error) => error.code === 'ERR_MODULE_NOT_FOUND' && error.message.includes("'" + peer));

// The standalone file, as a page's script tag loads it. The names it needs at load time are all the browser there is here.
const elements = new Map();
globalThis.HTMLElement = class {};
globalThis.customElements = { get: (name) => elements.get(name), define: (name, element) => elements.set(name, element) };
const standalone = await import(${JSON.stringify(pathToFileURL(join(modules, '@logbird', 'embed', 'dist', 'standalone.js')).href)});
assert.deepEqual([...elements.keys()], ['logbird-history']);
assert.equal(typeof standalone.mountHistory, 'function');
assert.equal(typeof standalone.createViewerClient, 'function');
`,
  );
  execFileSync(process.execPath, ['check.mjs'], { cwd: app, stdio: 'inherit' });
  console.log(
    'ok: outbox, investigation and embed install and load without bullmq, react or vue, and the standalone file registers <logbird-history>',
  );
} finally {
  rmSync(app, { recursive: true, force: true });
}
