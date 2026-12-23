import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type AppConfig, CONFIG_FILE, type Classification, type Privacy, readConfig, readPrivacy } from './config.ts';
import { type App, describeApp, findApps } from './detect.ts';
import { CliError, display, readJson, type Workspace } from './files.ts';
import { type FoundItem, type Inventory, takeInventory } from './inventory.ts';
import { parsePrismaSchema, scalarFields, type SchemaModel } from './prisma-schema.ts';

export type Status = 'instrumented' | 'missing' | 'unknown' | 'excluded' | 'no-writes';
export interface Item extends Omit<FoundItem, 'finding'> {
  status: Status;
  /** The declared reason of an excluded item. */
  reason?: string;
}
export interface Failure {
  code: 'missing_coverage' | 'coverage_lost' | 'unclassified_field' | 'new_unknown' | 'unconfigured_app';
  item: string;
  place?: { file: string; line: number };
  message: string;
}
interface Diff {
  failures: Failure[];
  /** New since the baseline and worth a look, without failing the check. */
  notices: Failure[];
  /** Baseline entries that are better now or gone. Writing the baseline again keeps them that way. */
  resolved: string[];
}
export interface AppCoverage {
  app: string;
  dir: string;
  configured: boolean;
  frameworks: { id: string; name: string; inventory: string | null }[];
  files: number;
  summary: Record<Status, number>;
  items: Item[];
  fields: Record<Classification, number>;
  /** `Model.field`, or `Model.*` for a model that the privacy file does not name. */
  unclassified: string[];
  warnings: string[];
  diff?: Diff;
}
interface Baseline {
  version: 1;
  app: string;
  evidence: 'static-code-inventory';
  items: Record<string, Status>;
  unclassified: string[];
}

export const SECRET_FIELD = /passw(or)?d|secret|token|otp|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;

export function readModels(files: string[], root: string): SchemaModel[] {
  return parsePrismaSchema(
    files.map((file) => {
      try {
        return { file, text: readFileSync(file, 'utf8') };
      } catch {
        throw new CliError(`The Prisma schema ${display(root, file)} could not be read.`);
      }
    }),
  );
}

export interface Survey {
  models: SchemaModel[];
  inventory: Inventory;
}
/** Reads the code of an application, with the parts of the inventory that no source file shows. */
export function survey(app: App, workspace: Workspace, folders: string[], schema: string[], privacyFile: string, privacy: Privacy): Survey {
  const models = readModels(schema, workspace.root);
  const captures = new Map<string, string>(Object.entries(privacy.models).map(([name, model]) => [name, model.capture]));
  const inventory = takeInventory(workspace, folders, models, { file: privacyFile, captures });
  const gap = (id: string, note: string) => inventory.gaps.push({ id, kind: 'gap', finding: 'unknown', notes: [note], captures: [] });
  for (const framework of app.frameworks)
    if (framework.inventory === null) gap(`framework ${framework.id}`, `${framework.name} is in use. This inventory does not read its writes.`);
  if (app.frameworks.some((framework) => framework.id === 'prisma') && models.length === 0)
    gap('framework prisma', 'Prisma is in use, but no schema with models was found.');
  return { models, inventory };
}

function cover(app: App, workspace: Workspace, config: AppConfig): AppCoverage {
  const { dir } = app.package;
  const privacy = readPrivacy(dir, workspace.root, config);
  const { models, inventory } = survey(
    app,
    workspace,
    config.source.map((folder) => resolve(dir, folder)),
    config.schema.map((file) => resolve(dir, file)),
    resolve(dir, config.privacy),
    privacy,
  );
  const warnings: string[] = [];
  if (inventory.files === 0) warnings.push('No source file was found in the "source" folders, so nothing was checked.');

  const excluded = new Map(config.exclude.map((item) => [item.item, item.reason]));
  const items = [...inventory.routes, ...inventory.workers, ...inventory.models, ...inventory.gaps].map((found): Item => {
    const { id, kind, place, notes, captures, finding } = found;
    const skipped = kind === 'model' ? privacy.models[id.slice('model '.length)] : undefined;
    const reason = excluded.get(id) ?? (skipped?.capture === 'skip' ? skipped.reason : undefined);
    const item: Item = { id, kind, status: reason === undefined ? finding : 'excluded', notes, captures };
    if (place) item.place = place;
    if (reason !== undefined) item.reason = reason;
    return item;
  });
  for (const id of excluded.keys())
    if (!items.some((item) => item.id === id)) warnings.push(`The exclusion "${id}" matches nothing. Remove it or fix its name.`);

  const fields: Record<Classification, number> = { safe: 0, personal: 0, secret: 0, unclassified: 0 };
  const unclassified: string[] = [];
  for (const model of models) {
    const policy = Object.hasOwn(privacy.models, model.name) ? privacy.models[model.name] : undefined;
    if (!policy) {
      unclassified.push(`${model.name}.*`);
      fields.unclassified += scalarFields(model).length;
      continue;
    }
    if (policy.capture !== 'full') continue;
    for (const field of scalarFields(model)) {
      const classification =
        policy.fields && Object.hasOwn(policy.fields, field.name) ? (policy.fields[field.name] as Classification) : 'unclassified';
      fields[classification]++;
      if (classification === 'unclassified') unclassified.push(`${model.name}.${field.name}`);
      if (classification === 'safe' && SECRET_FIELD.test(field.name))
        warnings.push(`${model.name}.${field.name} is classified safe, but its name suggests a secret.`);
      if (model.primaryKey.includes(field.name) && (classification === 'personal' || classification === 'secret'))
        warnings.push(
          `${model.name}.${field.name} is ${classification} and part of the primary key, which every event of the model records. Skip the model instead.`,
        );
    }
    const names = new Set(scalarFields(model).map((field) => field.name));
    for (const name of Object.keys(policy.fields ?? {}))
      if (!names.has(name)) warnings.push(`${config.privacy} names ${model.name}.${name}, which the schema does not have.`);
  }
  const known = new Set(models.map((model) => model.name));
  for (const name of Object.keys(privacy.models))
    if (!known.has(name)) warnings.push(`${config.privacy} names the model ${name}, which the schema does not have.`);

  const summary: Record<Status, number> = { instrumented: 0, missing: 0, unknown: 0, excluded: 0, 'no-writes': 0 };
  for (const item of items) summary[item.status]++;
  return {
    app: config.app,
    dir: display(workspace.root, dir),
    configured: true,
    frameworks: app.frameworks,
    files: inventory.files,
    summary,
    items,
    fields,
    unclassified: unclassified.sort(),
    warnings,
  };
}

function readBaseline(file: string, label: string): Baseline {
  if (!existsSync(file)) throw new CliError(`${label} is missing. Review the report, then create it with: logbird coverage --write-baseline`);
  const value = readJson(file, label) as Partial<Baseline> | null;
  const statuses = ['instrumented', 'missing', 'unknown', 'excluded', 'no-writes'];
  if (
    value?.version !== 1 ||
    value.items === null ||
    typeof value.items !== 'object' ||
    !Object.values(value.items).every((status) => statuses.includes(status)) ||
    !Array.isArray(value.unclassified)
  )
    throw new CliError(`${label} is not a coverage baseline.`);
  return value as Baseline;
}

function compare(coverage: AppCoverage, baseline: Baseline, strict: boolean): Diff {
  const diff: Diff = { failures: [], notices: [], resolved: [] };
  const before = (id: string) => (Object.hasOwn(baseline.items, id) ? baseline.items[id] : undefined);
  for (const item of coverage.items) {
    const old = before(item.id);
    if (old === item.status) continue;
    const base = { item: item.id, ...(item.place ? { place: item.place } : {}) };
    const why = item.notes.join(' ');
    if (item.status === 'missing') diff.failures.push({ ...base, code: old === 'instrumented' ? 'coverage_lost' : 'missing_coverage', message: why });
    else if (item.status === 'unknown') {
      const lost = old === 'instrumented';
      const failure: Failure = { ...base, code: lost ? 'coverage_lost' : 'new_unknown', message: why };
      (lost || strict ? diff.failures : diff.notices).push(failure);
    } else if (old === 'missing' || old === 'unknown') diff.resolved.push(item.id);
  }
  const accepted = new Set(baseline.unclassified);
  for (const field of coverage.unclassified) {
    // A field of a model that was unclassified as a whole is not new.
    if (accepted.has(field) || accepted.has(`${field.split('.')[0]}.*`)) continue;
    diff.failures.push({ code: 'unclassified_field', item: field, message: 'Classify it as safe, personal or secret in the privacy file.' });
  }
  const current = new Set([...coverage.items.map((item) => item.id), ...coverage.unclassified]);
  for (const [id, status] of Object.entries(baseline.items)) if (!current.has(id) && status !== 'instrumented') diff.resolved.push(id);
  for (const field of baseline.unclassified) if (!current.has(field)) diff.resolved.push(field);
  return diff;
}

export interface CoverageOptions {
  only: string[];
  mode: 'report' | 'ci' | 'write-baseline';
  strict: boolean;
}
export interface CoverageReport {
  schemaVersion: 1;
  command: 'coverage';
  /** Where every status in the report comes from. */
  evidence: 'static-code-inventory';
  /** This command sends nothing and asks no server, so it cannot say which events arrived. */
  deliveredEvents: 'not-checked';
  mode: CoverageOptions['mode'];
  ok: boolean;
  apps: AppCoverage[];
  written: string[];
}

export function selectApps(workspace: Workspace, cwd: string, only: string[]): App[] {
  const at = (dir: string) => workspace.packages.find((item) => item.dir === dir);
  if (only.length)
    return only.map((path) => {
      const item = at(resolve(cwd, path));
      if (!item) throw new CliError(`${path} is not a package of this workspace.`);
      return describeApp(item, workspace);
    });
  const here = at(cwd);
  if (here && cwd !== workspace.root) return [describeApp(here, workspace)];
  const apps = findApps(workspace);
  const configured = workspace.packages.filter((item) => existsSync(resolve(item.dir, CONFIG_FILE)) && !apps.some((app) => app.package === item));
  return [...apps, ...configured.map((item) => describeApp(item, workspace))];
}

export function runCoverage(workspace: Workspace, cwd: string, options: CoverageOptions): CoverageReport {
  const apps = selectApps(workspace, cwd, options.only);
  if (apps.length === 0)
    throw new CliError('No application was found here. Run the command in a package that uses Hono, Prisma or BullMQ, or name one with --app.');
  const written: string[] = [];
  const results = apps.map((app): AppCoverage => {
    const { dir, name } = app.package;
    const config = readConfig(dir, workspace.root);
    if (!config) {
      const failure: Failure = { code: 'unconfigured_app', item: `app ${name}`, message: 'It has no logbird.config.json. Run: logbird init' };
      return {
        app: name,
        dir: display(workspace.root, dir),
        configured: false,
        frameworks: app.frameworks,
        files: 0,
        summary: { instrumented: 0, missing: 0, unknown: 0, excluded: 0, 'no-writes': 0 },
        items: [],
        fields: { safe: 0, personal: 0, secret: 0, unclassified: 0 },
        unclassified: [],
        warnings: ['It has no logbird.config.json, so nothing was checked. Run: logbird init'],
        ...(options.mode === 'ci' ? { diff: { failures: [failure], notices: [], resolved: [] } } : {}),
      };
    }
    const coverage = cover(app, workspace, config);
    const file = resolve(dir, config.baseline);
    const label = display(workspace.root, file);
    if (options.mode === 'ci') coverage.diff = compare(coverage, readBaseline(file, label), options.strict);
    if (options.mode === 'write-baseline') {
      // Refuses to replace a file that is something else.
      if (existsSync(file)) readBaseline(file, label);
      const baseline: Baseline = {
        version: 1,
        app: config.app,
        evidence: 'static-code-inventory',
        items: Object.fromEntries(coverage.items.map((item) => [item.id, item.status] as const).sort(([a], [b]) => (a < b ? -1 : 1))),
        unclassified: coverage.unclassified,
      };
      writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);
      written.push(label);
    }
    return coverage;
  });
  return {
    schemaVersion: 1,
    command: 'coverage',
    evidence: 'static-code-inventory',
    deliveredEvents: 'not-checked',
    mode: options.mode,
    ok: results.every((result) => !result.diff?.failures.length),
    apps: results,
    written,
  };
}
