import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CliError, display, inside, readJson } from './files.ts';

export const CONFIG_FILE = 'logbird.config.json';
const CLASSES = ['safe', 'personal', 'secret', 'unclassified'] as const;
export type Classification = (typeof CLASSES)[number];

export interface Exclusion {
  item: string;
  reason: string;
}
export interface AppConfig {
  version: 1;
  app: string;
  /** Folders to scan, relative to the application. */
  source: string[];
  /** Prisma schema files, relative to the application. */
  schema: string[];
  /** The privacy file, which the generated Prisma setup also reads. */
  privacy: string;
  baseline: string;
  exclude: Exclusion[];
}
export interface ModelPrivacy {
  capture: 'full' | 'summary' | 'skip';
  /** Required for `skip`. */
  reason?: string;
  primaryKey?: string | string[];
  fields?: Record<string, Classification>;
}
export interface Privacy {
  version: 1;
  models: Record<string, ModelPrivacy>;
}

type Fields = Record<string, unknown>;
const isRecord = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CliError(message);
}
/** A misspelled key would otherwise be ignored, and the setting it was meant to change would keep its default. */
function onlyKeys(value: Fields, allowed: readonly string[], label: string): void {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  check(extra.length === 0, `${label} has an unknown key: ${extra.join(', ')}. Allowed keys: ${allowed.join(', ')}.`);
}

export function readConfig(dir: string, root: string): AppConfig | undefined {
  const file = join(dir, CONFIG_FILE);
  if (!existsSync(file)) return undefined;
  const label = display(root, file);
  const value = readJson(file, label);
  check(isRecord(value), `${label} must hold an object.`);
  onlyKeys(value, ['version', 'app', 'source', 'schema', 'privacy', 'baseline', 'exclude'], label);
  check(value.version === 1, `${label}: "version" must be 1.`);
  check(isText(value.app), `${label}: "app" must be a name.`);
  for (const key of ['source', 'schema'] as const) check(isTexts(value[key]), `${label}: "${key}" must be a list of paths.`);
  check((value.source as string[]).length > 0, `${label}: "source" must name at least one folder.`);
  for (const key of ['privacy', 'baseline'] as const) {
    check(isText(value[key]), `${label}: "${key}" must be a path.`);
    check(inside(dir, resolve(dir, value[key])), `${label}: "${key}" must be inside the application folder.`);
  }
  check(Array.isArray(value.exclude), `${label}: "exclude" must be a list.`);
  for (const item of value.exclude as unknown[]) {
    check(isRecord(item), `${label}: every exclusion must be an object with "item" and "reason".`);
    onlyKeys(item, ['item', 'reason'], `${label}: an exclusion`);
    check(isText(item.item), `${label}: an exclusion has no "item".`);
    check(isText(item.reason), `${label}: the exclusion of "${item.item}" needs a "reason".`);
  }
  return value as unknown as AppConfig;
}

export function readPrivacy(dir: string, root: string, config: AppConfig): Privacy {
  const file = resolve(dir, config.privacy);
  const label = display(root, file);
  check(existsSync(file), `${label} is missing. ${CONFIG_FILE} names it as the privacy file.`);
  const value = readJson(file, label);
  check(isRecord(value) && isRecord(value.models), `${label} must hold an object with "models".`);
  onlyKeys(value, ['version', 'models'], label);
  check(value.version === 1, `${label}: "version" must be 1.`);
  for (const [name, model] of Object.entries(value.models)) {
    const at = `${label}: model ${name}`;
    check(isRecord(model), `${at} must be an object.`);
    onlyKeys(model, ['capture', 'reason', 'primaryKey', 'fields'], at);
    check(model.capture === 'full' || model.capture === 'summary' || model.capture === 'skip', `${at}: "capture" must be full, summary or skip.`);
    check(model.capture !== 'skip' || isText(model.reason), `${at} is skipped and needs a "reason".`);
    check(model.primaryKey === undefined || isText(model.primaryKey) || isTexts(model.primaryKey), `${at}: "primaryKey" must name fields.`);
    check(model.fields === undefined || isRecord(model.fields), `${at}: "fields" must be an object.`);
    for (const [field, classification] of Object.entries(model.fields ?? {}))
      check((CLASSES as readonly unknown[]).includes(classification), `${at}: field ${field} must be ${CLASSES.join(', ')}.`);
  }
  return value as unknown as Privacy;
}
