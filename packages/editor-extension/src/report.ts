import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const CONFIG_FILE = 'logbird.config.json';

/** The parts of `logbird coverage --json` that this extension uses. */
interface Place {
  file: string;
  line: number;
}
interface Item {
  id: string;
  status: string;
  notes: string[];
  captures: (Place & { action?: string })[];
  place?: Place;
}
interface App {
  dir: string;
  configured: boolean;
  items: Item[];
  unclassified: string[];
  warnings: string[];
}

/** A place in an absolute file, with the columns of the line's text. Lines and columns start at 0. */
export interface Location {
  file: string;
  line: number;
  start: number;
  end: number;
}
export interface Finding {
  /** The CLI's own status or list the finding comes from. */
  code: 'missing' | 'unknown' | 'unclassified' | 'warning';
  message: string;
  location: Location;
  /** Where a model without coverage is written. */
  writes: Location[];
  /** The configuration file and the name under which the CLI can exclude the write. */
  exclude?: { config: string; item: string };
}
interface Target {
  label: string;
  status: string;
  /** As the CLI prints it. */
  place: string;
  location: Location;
}
export interface AppResult {
  dir: string;
  findings: Finding[];
  targets: Target[];
}

export function parseReport(text: string): App[] {
  const report = JSON.parse(text) as { schemaVersion?: unknown; command?: unknown; apps: App[] };
  if (report.schemaVersion !== 1 || report.command !== 'coverage')
    throw new Error('The installed Logbird CLI prints a report that this version of the extension does not read. Update both to the same version.');
  return report.apps;
}

/**
 * The folder that the report's paths start from. The CLI uses the root of the package workspace, which can lie above the
 * folder it ran in, and does not print it. It is the nearest folder that has every application the report names.
 */
function reportRoot(folder: string, apps: readonly App[]): string {
  for (const start of new Set([folder, realpathSync.native(folder)]))
    for (let dir = start; ; dir = dirname(dir)) {
      if (apps.every((app) => existsSync(join(dir, app.dir, app.configured ? CONFIG_FILE : 'package.json')))) return dir;
      if (dirname(dir) === dir) break;
    }
  throw new Error(`The applications in the report were not found from ${folder}.`);
}

/** Turns the CLI's report into findings and targets with absolute files. */
export function readReport(text: string, folder: string): AppResult[] {
  const apps = parseReport(text);
  const root = reportRoot(folder, apps);
  const lines = new Map<string, string[]>();
  const locate = ({ file, line }: Place): Location => {
    const path = join(root, file);
    let content = lines.get(path);
    if (!content) lines.set(path, (content = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []));
    const source = content[line - 1] ?? '';
    return { file: path, line: line - 1, start: source.length - source.trimStart().length, end: source.trimEnd().length };
  };
  /** `Written through a client without the extension: src/a.ts:7, src/b.ts:17.` */
  const writesIn = (note: string) =>
    note
      .slice(note.lastIndexOf(': ') + 2)
      .replace(/\.$/, '')
      .split(', ')
      .flatMap((text) => {
        const [, file, line] = /^(.+):(\d+)$/.exec(text) ?? [];
        return file && existsSync(join(root, file)) ? [locate({ file, line: Number(line) })] : [];
      });

  return apps.map((app) => {
    const config = join(root, app.dir, CONFIG_FILE);
    // What has no place in the code is a matter of the configuration, or of its absence.
    const general = locate({ file: join(app.dir, app.configured ? CONFIG_FILE : 'package.json'), line: 1 });
    const findings = app.items.flatMap((item): Finding[] =>
      item.status === 'missing' || item.status === 'unknown'
        ? [
            {
              code: item.status,
              message: [item.id, ...item.notes].join('\n'),
              location: item.place ? locate(item.place) : general,
              writes: item.notes.flatMap(writesIn),
              exclude: { config, item: item.id },
            },
          ]
        : [],
    );
    if (app.unclassified.length)
      findings.push({
        code: 'unclassified',
        message: `Classify each field as safe, personal or secret in the privacy file: ${app.unclassified.join(', ')}`,
        location: general,
        writes: [],
      });
    for (const message of app.warnings) findings.push({ code: 'warning', message, location: general, writes: [] });

    const target = (label: string, status: string, place: Place): Target => ({
      label,
      status,
      place: `${place.file}:${place.line}`,
      location: locate(place),
    });
    const targets = app.items.flatMap((item) => [
      ...(item.place ? [target(item.id, item.status, item.place)] : []),
      ...item.captures.flatMap((capture) => (capture.action ? [target(capture.action, item.status, capture)] : [])),
    ]);
    return { dir: join(root, app.dir), findings, targets };
  });
}
