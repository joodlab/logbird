import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { app, cleanUp, installCli, temporary, writeFiles } from '../fixture.ts';

/**
 * Runs suite.cjs in an actual editor, once in a trusted and once in a restricted workspace. LOGBIRD_EDITOR is the editor's
 * executable. Settings and extensions are kept in a temporary folder, apart from yours. LOGBIRD_EXTENSION tests another
 * copy of the extension, such as an unpacked VSIX, which must hold suite.cjs.
 */
const editor = process.env.LOGBIRD_EDITOR;
if (!editor) throw new Error('Set LOGBIRD_EDITOR to the executable of the editor.');
const copy = process.env.LOGBIRD_EXTENSION;
const extension = copy ?? join(import.meta.dirname, '..', '..');
const suite = join(copy ?? import.meta.dirname, 'suite.cjs');

const workspace = { 'pnpm-workspace.yaml': 'packages:\n  - .\n' };
const folders = ['bookings', 'desk'].map((name) => installCli(temporary({ ...workspace, ...app(name) })));
const without = temporary({ 'notes.txt': 'No application here.' });
const home = temporary();
writeFiles(home, {
  'test.code-workspace': JSON.stringify({ folders: [...folders, without].map((path) => ({ path })) }),
  'data/User/settings.json': JSON.stringify({
    'security.workspace.trust.startupPrompt': 'never',
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false,
    'git.enabled': false,
    'chat.disableAIFeatures': true,
  }),
});
// The variables of an editor that this script was started from would change how the new one runs.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:VSCODE_|ELECTRON_)/.test(name)));

for (const trusted of [true, false]) {
  const { status, error } = spawnSync(
    editor,
    [
      join(home, 'test.code-workspace'),
      `--extensionDevelopmentPath=${extension}`,
      `--extensionTestsPath=${suite}`,
      `--user-data-dir=${join(home, 'data')}`,
      `--extensions-dir=${join(home, 'extensions')}`,
      '--disable-extensions',
      '--skip-welcome',
      '--skip-release-notes',
      ...(trusted ? ['--disable-workspace-trust'] : []),
    ],
    { env: { ...env, LOGBIRD_TEST_TRUSTED: String(trusted) }, stdio: 'inherit', timeout: 60_000 },
  );
  if (error) console.error(error.message);
  if (status !== 0) {
    process.exitCode = 1;
    break;
  }
}
cleanUp();
