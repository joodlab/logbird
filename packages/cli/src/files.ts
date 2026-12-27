import { existsSync, globSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseExpression } from '@babel/parser';

export interface Manifest {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
  exports?: unknown;
  main?: string;
  module?: string;
  types?: string;
  imports?: Record<string, unknown>;
}
export interface Package {
  dir: string;
  name: string;
  manifest: Manifest;
}
export interface Workspace {
  root: string;
  packages: Package[];
}

/** An error the user can act on. Its message is printed as is, so it never holds file contents. */
export class CliError extends Error {}

/** What an application installs from Logbird. Recognised by name, also inside Logbird's own repository. */
export const LOGBIRD_PACKAGES = new Set(['sdk', 'hono', 'prisma', 'vue', 'nuxt', 'tanstack-start', 'cli'].map((name) => `@logbird/${name}`));

const IGNORED = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'generated', '__generated__', 'vendor']);
const TESTS = new Set(['test', 'tests', '__tests__', '__mocks__', 'e2e', 'fixtures']);
const SOURCE = /\.[cm]?[jt]sx?$/;
const NOT_SOURCE = /\.d\.[cm]?ts$|\.(?:test|spec|stories|config)\.[cm]?[jt]sx?$/;

export const posix = (path: string): string => path.split(sep).join('/');
export const display = (root: string, path: string): string => posix(relative(root, path)) || '.';
export const inside = (root: string, path: string): boolean => {
  const from = relative(root, path);
  return from === '' || (from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from));
};
const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
const isDirectory = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

export function readJson(path: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new CliError(`${label} could not be read.`);
  }
  try {
    return JSON.parse(text);
  } catch {
    // The parser's own message can quote the file.
    throw new CliError(`${label} is not valid JSON.`);
  }
}

function readPackage(dir: string, root: string): Package | undefined {
  const file = join(dir, 'package.json');
  if (!isFile(file)) return undefined;
  const manifest = readJson(file, display(root, file)) as Manifest;
  return { dir, manifest, name: typeof manifest.name === 'string' && manifest.name ? manifest.name : display(dirname(dir), dir) };
}

/** The `packages:` list of pnpm-workspace.yaml. The file is a flat list in practice, so no YAML parser is needed. */
function pnpmPatterns(text: string): string[] {
  const patterns: string[] = [];
  let listing = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^packages\s*:/.test(line)) listing = true;
    else if (/^\S/.test(line) && !line.startsWith('-') && !line.startsWith('#')) listing = false;
    const item = listing ? /^\s*-\s*(['"]?)(.+?)\1\s*(?:#.*)?$/.exec(line)?.[2] : undefined;
    if (item) patterns.push(item);
  }
  return patterns;
}

function workspacePatterns(dir: string): string[] | undefined {
  const pnpm = join(dir, 'pnpm-workspace.yaml');
  if (isFile(pnpm)) {
    const patterns = pnpmPatterns(readFileSync(pnpm, 'utf8'));
    if (patterns.length) return patterns;
  }
  const workspaces = readPackage(dir, dir)?.manifest.workspaces;
  return Array.isArray(workspaces) ? workspaces : workspaces?.packages;
}

export function readWorkspace(cwd: string): Workspace {
  let root = cwd;
  let patterns: string[] | undefined;
  for (let dir = cwd; ; dir = dirname(dir)) {
    patterns = workspacePatterns(dir);
    if (patterns) root = dir;
    if (patterns || existsSync(join(dir, '.git')) || dirname(dir) === dir) break;
  }
  const dirs = new Set([root, cwd]);
  const include = (patterns ?? []).filter((pattern) => !pattern.startsWith('!'));
  const exclude = (patterns ?? []).filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1).replace(/\/+$/, ''));
  const manifests = (list: string[]) =>
    list.length
      ? globSync(
          list.map((pattern) => `${pattern.replace(/\/+$/, '')}/package.json`),
          { cwd: root, exclude: (path) => /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(String(path)) },
        )
      : [];
  const excluded = new Set(manifests(exclude));
  for (const manifest of manifests(include)) if (!excluded.has(manifest)) dirs.add(dirname(resolve(root, manifest)));
  return { root, packages: [...dirs].sort().flatMap((dir) => readPackage(dir, root) ?? []) };
}

export const dependenciesOf = (manifest: Manifest): Record<string, string> => ({
  ...manifest.peerDependencies,
  ...manifest.devDependencies,
  ...manifest.dependencies,
});

/** Source files below a directory, without tests, build output, hidden folders and nested packages. Links are not followed. */
export function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  const visit = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || IGNORED.has(entry.name) || TESTS.has(entry.name) || isFile(join(path, 'package.json'))) continue;
        visit(path);
      } else if (entry.isFile() && SOURCE.test(entry.name) && !NOT_SOURCE.test(entry.name)) found.push(path);
    }
  };
  if (isDirectory(dir)) visit(dir);
  return found;
}

/** The Prisma schema files of a package: the folder or file Prisma reads by default. */
export function schemaFiles(dir: string): string[] {
  for (const candidate of ['prisma/schema.prisma', 'schema.prisma', 'prisma/schema', 'prisma']) {
    const path = join(dir, candidate);
    if (isFile(path)) return [path];
    if (isDirectory(path)) {
      const files = globSync('**/*.prisma', { cwd: path }).sort();
      if (files.length) return files.map((file) => join(path, file));
    }
  }
  return [];
}

type Literal = string | number | boolean | null | undefined | Literal[] | { [key: string]: Literal };
/** tsconfig files allow comments and trailing commas, which the parser already knows. */
function readJsonc(path: string): { [key: string]: Literal } | undefined {
  type Expression = ReturnType<typeof parseExpression>;
  const literal = (node: Expression): Literal => {
    if (node.type === 'StringLiteral' || node.type === 'NumericLiteral' || node.type === 'BooleanLiteral') return node.value;
    if (node.type === 'ArrayExpression') return node.elements.map((item) => (item ? literal(item as Expression) : undefined));
    if (node.type === 'ObjectExpression')
      return Object.fromEntries(
        node.properties.flatMap((property) =>
          property.type === 'ObjectProperty' && property.key.type === 'StringLiteral'
            ? [[property.key.value, literal(property.value as Expression)]]
            : [],
        ),
      );
    return undefined;
  };
  try {
    const value = literal(parseExpression(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

interface Alias {
  pattern: string;
  targets: string[];
}
function aliasesOf(dir: string): Alias[] {
  const read = (path: string, depth: number): Alias[] => {
    const config = depth < 5 ? readJsonc(path) : undefined;
    if (!config) return [];
    const options = config.compilerOptions as { paths?: Record<string, string[]>; baseUrl?: string } | undefined;
    if (options?.paths) {
      const base = resolve(dirname(path), options.baseUrl ?? '.');
      return Object.entries(options.paths).map(([pattern, targets]) => ({ pattern, targets: targets.map((target) => resolve(base, target)) }));
    }
    const parents = typeof config.extends === 'string' ? [config.extends] : Array.isArray(config.extends) ? config.extends : [];
    for (const parent of parents) {
      if (typeof parent !== 'string' || !parent.startsWith('.')) continue;
      const found = read(resolve(dirname(path), parent.endsWith('.json') ? parent : `${parent}.json`), depth + 1);
      if (found.length) return found;
    }
    return [];
  };
  return read(join(dir, 'tsconfig.json'), 0);
}

const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
function sourceAt(path: string): string | undefined {
  if (isFile(path)) return path;
  const extension = extname(path);
  // TypeScript sources import the file name they compile to: './db.js' is db.ts.
  if (/^\.[cm]?jsx?$/.test(extension)) {
    const typescript = path.slice(0, -extension.length) + extension.replace('j', 't');
    for (const candidate of [typescript, `${typescript}x`]) if (isFile(candidate)) return candidate;
  }
  for (const candidate of EXTENSIONS) if (isFile(path + candidate)) return path + candidate;
  for (const candidate of EXTENSIONS) if (isFile(join(path, `index${candidate}`))) return join(path, `index${candidate}`);
  return undefined;
}

function matchPattern(pattern: string, specifier: string): string | undefined {
  const [head = '', tail] = pattern.split('*');
  if (tail === undefined) return pattern === specifier ? '' : undefined;
  return specifier.length >= head.length + tail.length && specifier.startsWith(head) && specifier.endsWith(tail)
    ? specifier.slice(head.length, specifier.length - tail.length)
    : undefined;
}

function exportTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(exportTarget).find(Boolean);
  if (value && typeof value === 'object') {
    const conditions = value as Record<string, unknown>;
    for (const name of ['source', 'types', 'import', 'node', 'default', 'require']) {
      const target = exportTarget(conditions[name]);
      if (target) return target;
    }
  }
  return undefined;
}

export type Resolution = { kind: 'file'; file: string } | { kind: 'package' } | { kind: 'missing' };

/** Follows an import to application source. A specifier that names a dependency stays a package, and anything else is missing. */
export function createResolver(workspace: Workspace): (from: string, specifier: string) => Resolution {
  const byName = new Map(workspace.packages.map((item) => [item.name, item]));
  const aliases = new Map<string, Alias[]>();
  const owner = (file: string) =>
    workspace.packages.filter((item) => inside(item.dir, file)).sort((a, b) => b.dir.length - a.dir.length)[0] ?? workspace.packages[0];
  const found = (path: string | undefined): Resolution => {
    const file = path === undefined ? undefined : sourceAt(path);
    return file ? { kind: 'file', file } : { kind: 'missing' };
  };
  return (from, specifier) => {
    if (specifier.startsWith('.') || isAbsolute(specifier)) return found(resolve(dirname(from), specifier));
    const app = owner(from);
    if (app) {
      let paths = aliases.get(app.dir);
      if (!paths) aliases.set(app.dir, (paths = aliasesOf(app.dir)));
      for (const { pattern, targets } of paths) {
        const rest = matchPattern(pattern, specifier);
        if (rest === undefined) continue;
        const file = targets.map((target) => sourceAt(target.replace('*', rest))).find(Boolean);
        if (file) return { kind: 'file', file };
        if (pattern !== '*') return { kind: 'missing' };
      }
      if (specifier.startsWith('#')) {
        for (const [pattern, value] of Object.entries(app.manifest.imports ?? {})) {
          const rest = matchPattern(pattern, specifier);
          const target = rest === undefined ? undefined : exportTarget(value);
          if (target && rest !== undefined) return found(resolve(app.dir, target.replace('*', rest)));
        }
        return { kind: 'missing' };
      }
    }
    const name = specifier
      .split('/')
      .slice(0, specifier.startsWith('@') ? 2 : 1)
      .join('/');
    const linked = byName.get(name);
    if (!linked || LOGBIRD_PACKAGES.has(name)) return { kind: 'package' };
    const subpath = `.${specifier.slice(name.length)}`;
    const { exports } = linked.manifest;
    if (exports !== undefined) {
      if (subpath === '.' && (typeof exports === 'string' || !Object.keys(exports as object).some((key) => key.startsWith('.'))))
        return found(resolve(linked.dir, exportTarget(exports) ?? 'index'));
      for (const [pattern, value] of Object.entries(exports as Record<string, unknown>)) {
        const rest = matchPattern(pattern, subpath);
        const target = rest === undefined ? undefined : exportTarget(value);
        if (target && rest !== undefined) return found(resolve(linked.dir, target.replace('*', rest)));
      }
      return { kind: 'missing' };
    }
    if (subpath !== '.') return found(resolve(linked.dir, subpath));
    const entry = [linked.manifest.types, linked.manifest.module, linked.manifest.main, 'src/index', 'index'];
    const file = entry.map((item) => (item && !item.endsWith('.d.ts') ? sourceAt(resolve(linked.dir, item)) : undefined)).find(Boolean);
    return file ? { kind: 'file', file } : { kind: 'missing' };
  };
}

/** Hides literals that look like credentials. Route paths, queue names and action names are printed, and any of them can hold one. */
export function maskSecrets(text: string): string {
  return text
    .replace(/:\/\/[^\s/@]+@/g, '://[redacted]@')
    .replace(/\beyJ[\w-]{8,}(?:\.[\w-]+)*/g, '[redacted]')
    .replace(/\b(?:sk|pk|rk|lb|whsec|xox[abeoprs]|gh[opsur]|github_pat|glpat|AKIA|ASIA)[-_A-Z0-9][\w-]{10,}/g, '[redacted]')
    .replace(/[A-Za-z0-9+_=-]{24,}/g, (run) => (/\d/.test(run) && /[A-Za-z]/.test(run) ? '[redacted]' : run));
}
