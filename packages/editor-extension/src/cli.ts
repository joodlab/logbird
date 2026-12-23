import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** The CLI file that Node would use for this folder: the nearest installed `@logbird/cli`. */
export function findCli(folder: string): string | undefined {
  for (let dir = folder; ; dir = dirname(dir)) {
    const root = join(dir, 'node_modules', '@logbird', 'cli');
    const manifest = join(root, 'package.json');
    if (existsSync(manifest)) {
      const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { bin?: string | Record<string, string> };
      const file = typeof bin === 'string' ? bin : bin?.logbird;
      return file ? resolve(root, file) : undefined;
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * Runs `logbird coverage --json`, which reads files and writes nothing. It uses the editor's own Node, so no shell and no
 * PATH lookup is involved, and it does not pass on the editor's environment, which can hold credentials.
 */
export function runCoverage(cli: string, folder: string, signal?: AbortSignal): Promise<string> {
  return new Promise((done, fail) => {
    execFile(
      process.execPath,
      [cli, 'coverage', '--json'],
      { cwd: folder, env: { ELECTRON_RUN_AS_NODE: '1' }, signal, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => (error ? fail(new Error(stderr.trim() || error.message, { cause: error })) : done(stdout)),
    );
  });
}
