import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
  type AppConfig,
  CONFIG_FILE,
  type Classification,
  type Exclusion,
  type ModelPrivacy,
  type Privacy,
  readConfig,
  readPrivacy,
} from './config.ts';
import { readModels, SECRET_FIELD, selectApps, survey } from './coverage.ts';
import type { App } from './detect.ts';
import { CliError, dependenciesOf, display, inside, posix, type Workspace } from './files.ts';
import type { Inventory, Place } from './inventory.ts';
import { scalarFields, type SchemaModel } from './prisma-schema.ts';
import { type Action, templates } from './templates.ts';

interface PlannedFile {
  path: string;
  /** `create` is new. `keep` exists, and init never changes it. */
  action: 'create' | 'keep';
  /** For a kept file: whether it already holds what init would write. */
  same?: boolean;
  content: string;
}
export interface AppPlan {
  app: string;
  dir: string;
  frameworks: { id: string; name: string; inventory: string | null }[];
  files: PlannedFile[];
  /** Fields and models whose classification a person has to decide. */
  decisions: string[];
  exclusions: Exclusion[];
  /** Changes to existing files, which init describes and does not make. */
  steps: string[];
}
export interface InitReport {
  schemaVersion: 1;
  command: 'init';
  written: boolean;
  apps: AppPlan[];
}

const PERSONAL_FIELD =
  /e?mail|phone|mobile|address|(?:first|last|full|given|family|guest|customer|display|user)_?name|birth|(?:^|_)dob$|gender|passport|national|ssn|tax_?id|iban|card|(?:^|_)ip$|ip_?address|user_?agent|notes?$|comment|message|body$|latitude|longitude/i;
const CREDENTIAL_MODEL = /^(?:Session|Account|Verification|.*Token|ApiKey|.*Credential|Passkey|TwoFactor|PasswordReset.*)$/;
const PLUMBING_MODEL = /^(?:Outbox.*|.*Outbox|IdempotencyKey|Migration|.*Lock)$/;
const PROBE = /^\/(?:.*\/)?(?:health|healthz|live|livez|ready|readyz|metrics|csp-report)$/;

const snake = (text: string): string =>
  text
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
const singular = (word: string): string =>
  /ies$/.test(word)
    ? word.replace(/ies$/, 'y')
    : /(?:ss|us|is)$/.test(word)
      ? word
      : /(?:x|ch|sh|ss)es$/.test(word)
        ? word.slice(0, -2)
        : word.replace(/s$/, '');

function suggestField(name: string, field: { generated: boolean; foreignKey: boolean; type: string }): Classification {
  if (SECRET_FIELD.test(name)) return 'secret';
  if (name === 'id' || field.generated || field.foreignKey) return 'safe';
  if (PERSONAL_FIELD.test(snake(name)) || PERSONAL_FIELD.test(name)) return 'personal';
  return field.type === 'DateTime' && /^(?:created|updated|deleted)(?:At|_at)$/.test(name) ? 'safe' : 'unclassified';
}
function suggestModel(model: SchemaModel): ModelPrivacy {
  if (CREDENTIAL_MODEL.test(model.name))
    return { capture: 'skip', reason: 'Suggested by init: holds sign-in credentials. Record sign-ins as explicit events.' };
  if (PLUMBING_MODEL.test(model.name)) return { capture: 'skip', reason: 'Suggested by init: internal bookkeeping, not a business record.' };
  const [key, ...rest] = model.primaryKey;
  const primaryKey = rest.length ? { primaryKey: model.primaryKey } : key !== undefined && key !== 'id' ? { primaryKey: key } : {};
  return {
    capture: 'full',
    ...primaryKey,
    fields: Object.fromEntries(scalarFields(model).map((field) => [field.name, suggestField(field.name, field)])),
  };
}

const VERBS: Record<string, string> = { POST: 'created', PUT: 'updated', PATCH: 'updated', DELETE: 'deleted', ALL: 'changed' };
function suggestActions(inventory: Inventory, excluded: Set<string>): Action[] {
  const actions = new Map<string, Action>();
  const add = (name: string, targets: string[], description: string) => {
    const before = actions.get(name);
    if (before) before.description += `; ${description}`;
    else actions.set(name, { name, targets, description });
  };
  const valid = (word: string) => /^[a-z]/.test(word);
  for (const { id, method, path } of inventory.routes) {
    if (excluded.has(id)) continue;
    const segments = path.split('/').filter((part) => part && !/^(?:api|v\d+)$/.test(part));
    const names = segments.filter((part) => /^[\w-]+$/.test(part)).map(snake);
    const last = segments.at(-1) ?? '';
    const afterParameter = /^[\w-]+$/.test(last) && (segments.at(-2) ?? '').startsWith(':');
    // `/bookings/:id/cancel` acts on a booking, `/bookings/:id/nights` creates a night.
    const verb = afterParameter && singular(snake(last)) === snake(last) ? snake(last) : undefined;
    const entity = singular((verb ? names.at(-2) : names.at(-1)) ?? '');
    if (valid(entity)) add(`${entity}.${verb ?? VERBS[method] ?? 'changed'}`, [entity], `${method} ${path}`);
  }
  for (const { id, queue } of inventory.workers) {
    const name = snake(queue);
    if (!excluded.has(id) && valid(name) && queue !== '<dynamic>') add(`${name}.processed`, [], `Jobs of the ${queue} queue`);
  }
  return [...actions.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

const at = (place: Place | undefined): string => (place ? ` (${place.file}:${place.line})` : '');
interface Remaining {
  app: App;
  workspace: Workspace;
  inventory: Inventory;
  folder: string;
  version: string;
  /** Fields that still need a class. */
  undecided: number;
  excluded: Set<string>;
  /** Whether a generated file still has, or will get, the content init writes. */
  untouched: (file: string) => boolean;
  baseline: { path: string; exists: boolean };
}
/** What is left to do, as far as the code shows it. A finished step is not repeated. */
function nextSteps({ app, workspace, inventory, folder, version, undecided, excluded, untouched, baseline }: Remaining): string[] {
  const has = (id: string) => app.frameworks.some((framework) => framework.id === id);
  const installed = dependenciesOf(app.package.manifest);
  const packages = ['@logbird/sdk', ...(has('hono') ? ['@logbird/hono'] : []), ...(has('prisma') ? ['@logbird/prisma'] : [])].filter(
    (name) => !Object.hasOwn(installed, name),
  );
  const pnpm = existsSync(join(workspace.root, 'pnpm-lock.yaml'));
  const silentWorkers = inventory.workers.filter((worker) => worker.captures.length === 0 && !excluded.has(worker.id));
  return [
    ...(packages.length
      ? [
          `Install the packages at this version: ${pnpm ? 'pnpm add --save-exact' : 'npm install --save-exact'} ${packages.map((name) => `${name}@${version}`).join(' ')}. If npm does not have it, use tarballs: https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs`,
        ]
      : []),
    ...(undecided ? [`Decide every "unclassified" field in ${folder}/privacy.json: safe, personal or secret.`] : []),
    ...(untouched('actions.ts') ? [`Rename the suggested actions in ${folder}/actions.ts.`] : []),
    ...(untouched('hono.ts') ? [`Return the signed-in user from actor() in ${folder}/hono.ts.`] : []),
    ...(has('hono') && inventory.wiring.capture.length === 0 ? [`Add app.use(capture) before the routes${at(inventory.wiring.honoApps[0])}.`] : []),
    ...(has('prisma')
      ? inventory.wiring.prismaClients.map((place) => `Extend the Prisma client: new PrismaClient(…).$extends(prismaAudit)${at(place)}.`)
      : []),
    ...silentWorkers.map((worker) => `Call auditForJob(job) from ${folder}/worker.ts in the processor of ${worker.queue}${at(worker.place)}.`),
    ...(untouched('client.ts')
      ? ['Set LOGBIRD_ENDPOINT and LOGBIRD_INGEST_KEY where the application runs, if they are not set. Do not commit the key.']
      : []),
    baseline.exists
      ? `Run logbird coverage --ci. ${baseline.path} exists: replace it with --write-baseline only after you reviewed what changed, because that accepts every gap in the report.`
      : 'Run logbird coverage and review its gaps. Then accept them with logbird coverage --write-baseline, and commit the baseline.',
  ];
}

function planApp(app: App, workspace: Workspace, version: string): AppPlan {
  const { dir, name, manifest } = app.package;
  const existing = readConfig(dir, workspace.root);
  const folder = existing ? posix(dirname(existing.privacy)) : existsSync(join(dir, 'src')) ? 'src/logbird' : 'logbird';
  const privacyPath = existing?.privacy ?? `${folder}/privacy.json`;
  const fromApp = (path: string) => posix(relative(dir, path)) || '.';
  const schema = existing ? existing.schema.map((file) => resolve(dir, file)) : app.schema;
  const source = existing?.source ?? app.parts.map((part) => fromApp(part.dir));
  const models = readModels(schema, workspace.root);
  const suggested: Privacy = { version: 1, models: Object.fromEntries(models.map((model) => [model.name, suggestModel(model)])) };
  const privacyExists = existsSync(resolve(dir, privacyPath));
  const config: AppConfig = existing ?? {
    version: 1,
    app: name,
    source,
    schema: schema.map(fromApp),
    privacy: privacyPath,
    baseline: 'logbird.baseline.json',
    exclude: [],
  };
  const privacy = privacyExists ? readPrivacy(dir, workspace.root, config) : suggested;
  const { inventory } = survey(
    app,
    workspace,
    source.map((path) => resolve(dir, path)),
    schema,
    resolve(dir, privacyPath),
    privacy,
  );
  if (!existing)
    config.exclude = inventory.routes
      .filter((route) => PROBE.test(route.path))
      .map((route) => ({ item: route.id, reason: 'Suggested by init: a probe, which changes no business record.' }));

  const has = (id: string) => app.frameworks.some((framework) => framework.id === id);
  const typescript = existsSync(join(dir, 'tsconfig.json'));
  const files = templates({
    app: name,
    extension: inventory.wiring.importExtension,
    hono: has('hono'),
    prisma: models.length > 0,
    bullmq: has('bullmq'),
    vitest: Object.hasOwn(dependenciesOf(manifest), 'vitest'),
    actions: suggestActions(inventory, new Set(config.exclude.map((item) => item.item))),
    privacy: suggested,
  });
  const contents = [
    [CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`],
    [privacyPath, files['privacy.json'] as string],
    ...Object.entries(files)
      .filter(([file]) => file !== 'privacy.json' && typescript)
      .map(([file, content]) => [`${folder}/${file}`, content]),
  ] as [string, string][];
  const planned = contents.map(([path, content]): PlannedFile => {
    const file = resolve(dir, path);
    // lstat also sees a link that points nowhere, which a write would follow.
    if (!lstatSync(file, { throwIfNoEntry: false })) return { path, action: 'create', content };
    return { path, action: 'keep', same: existsSync(file) && readFileSync(file, 'utf8').replaceAll('\r\n', '\n') === content, content };
  });
  const decisions = Object.entries(privacy.models).flatMap(([model, { fields = {} }]) =>
    Object.keys(fields)
      .filter((field) => fields[field] === 'unclassified')
      .map((field) => `${model}.${field}`),
  );
  return {
    app: name,
    dir: display(workspace.root, dir),
    frameworks: app.frameworks,
    files: planned,
    decisions,
    exclusions: config.exclude,
    steps: [
      ...(typescript ? [] : ['No tsconfig.json was found. Init writes only the configuration here, because the integration files are TypeScript.']),
      ...nextSteps({
        app,
        workspace,
        inventory,
        folder,
        version,
        undecided: decisions.length,
        excluded: new Set(config.exclude.map((item) => item.item)),
        untouched: (name) => planned.some((file) => file.path === `${folder}/${name}` && (file.action === 'create' || file.same)),
        baseline: { path: config.baseline, exists: existsSync(resolve(dir, config.baseline)) },
      }),
    ],
  };
}

/** Creates the new files of a plan. An existing file is never opened for writing, also when it appears after planning. */
function writePlan(dir: string, plan: AppPlan): void {
  const base = realpathSync(dir);
  for (const file of plan.files) {
    if (file.action === 'keep') continue;
    const target = resolve(dir, file.path);
    let parent = dirname(target);
    while (!existsSync(parent)) parent = dirname(parent);
    if (!inside(base, realpathSync(parent)))
      throw new CliError(`${file.path} leads outside the application folder through a link. Nothing was written there.`);
    mkdirSync(dirname(target), { recursive: true });
    try {
      writeFileSync(target, file.content, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      file.action = 'keep';
      file.same = false;
    }
  }
}

export function runInit(workspace: Workspace, cwd: string, options: { only: string[]; write: boolean; version: string }): InitReport {
  const apps = selectApps(workspace, cwd, options.only);
  if (apps.length === 0 || apps.every((app) => app.frameworks.length === 0))
    throw new CliError(
      'No supported framework was found. Init reads package.json for Hono, Prisma and BullMQ. Run it in an application folder or name one with --app.',
    );
  const plans = apps.map((app) => ({ app, plan: planApp(app, workspace, options.version) }));
  if (options.write) for (const { app, plan } of plans) writePlan(app.package.dir, plan);
  return { schemaVersion: 1, command: 'init', written: options.write, apps: plans.map(({ plan }) => plan) };
}
