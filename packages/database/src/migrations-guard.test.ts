import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// Raw-SQL-only indexes that Prisma's schema can't express. `prisma migrate dev` generates a DROP for them on the next
// schema change; such a migration must be edited before it is committed. Every migration is checked, not only later
// names: a backdated migration still runs on installations that already applied the creator.
const RAW_ONLY_INDEXES = [{ name: 'RetentionRun_failed_ingest_repair', createdIn: '20261111120000_retention_run_failed_ingest_repair' }];
const dir = fileURLToPath(new URL('../prisma/migrations', import.meta.url));
const migrations = readdirSync(dir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
const sql = (migration: string) => readFileSync(join(dir, migration, 'migration.sql'), 'utf8');
const dropsIndex = (text: string, name: string) => new RegExp(`DROP\\s+INDEX[^;]*"${name}"`, 'i').test(text);

it.each(RAW_ONLY_INDEXES)('keeps the raw-SQL-only index $name: created once and never dropped by any migration', ({ name, createdIn }) => {
  expect(migrations).toContain(createdIn);
  expect(sql(createdIn)).toMatch(new RegExp(`CREATE INDEX IF NOT EXISTS "${name}"[\\s\\S]*WHERE`));
  for (const migration of migrations.filter((m) => m !== createdIn))
    expect(dropsIndex(sql(migration), name), `${migration} drops ${name}`).toBe(false);
});

it('detects a drop in a backdated migration and the forms Prisma generates', () => {
  const name = 'RetentionRun_failed_ingest_repair';
  expect(dropsIndex(`-- DropIndex\nDROP INDEX "${name}";`, name)).toBe(true);
  expect(dropsIndex(`DROP INDEX IF EXISTS "public"."${name}";`, name)).toBe(true);
  expect(dropsIndex(`drop index concurrently "${name}";`, name)).toBe(true);
  expect(dropsIndex(`CREATE INDEX "${name}_other" ON "RetentionRun" ("projectId");`, name)).toBe(false);
});

// #138 rollback safety: the ApiKey roll fence (trigger + function) is raw SQL Prisma doesn't model. No later migration
// may drop or replace it with a weaker body.
const ROLL_FENCE = { createdIn: '20261122110000_api_key_roll_fence', trigger: 'ApiKey_roll_fence', fn: 'logbird_api_key_roll_fence' };
// Names may be quoted or not, and schema-qualified ("public"."x" or public.x).
const name = (n: string) => `(?:"?\\w+"?\\s*\\.\\s*)?"?${n}"?`;
const dropsFence = (text: string) =>
  new RegExp(`DROP\\s+(?:TRIGGER[^;]*${name(ROLL_FENCE.trigger)}|FUNCTION[^;]*${name(ROLL_FENCE.fn)})`, 'i').test(text) ||
  new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:CONSTRAINT\\s+)?TRIGGER\\s+${name(ROLL_FENCE.trigger)}`, 'i').test(text) ||
  new RegExp(`(?:CREATE\\s+OR\\s+REPLACE|ALTER)\\s+FUNCTION\\s+${name(ROLL_FENCE.fn)}`, 'i').test(text) ||
  new RegExp(`ALTER\\s+TRIGGER\\s+${name(ROLL_FENCE.trigger)}`, 'i').test(text) ||
  /ALTER\s+TABLE[^;]*"?ApiKey"?[^;]*DISABLE\s+TRIGGER/i.test(text);

it('keeps the ApiKey roll fence: created once, never dropped, replaced or disabled by a later migration', () => {
  expect(migrations).toContain(ROLL_FENCE.createdIn);
  const created = sql(ROLL_FENCE.createdIn);
  expect(created).toMatch(new RegExp(`CREATE TRIGGER "${ROLL_FENCE.trigger}" BEFORE INSERT ON "ApiKey"`));
  expect(created).toMatch(/IS DISTINCT FROM NEW\."scope"/);
  expect(created).toMatch(/replaced\."expiresAt" IS NOT NULL AND NEW\."expiresAt" IS NULL/);
  for (const migration of migrations.filter((m) => m !== ROLL_FENCE.createdIn)) expect(dropsFence(sql(migration)), migration).toBe(false);
  for (const statement of [
    `DROP TRIGGER IF EXISTS "${ROLL_FENCE.trigger}" ON "ApiKey";`,
    `drop function "${ROLL_FENCE.fn}"();`,
    `DROP FUNCTION public.${ROLL_FENCE.fn}() CASCADE;`,
    `DROP FUNCTION "public"."${ROLL_FENCE.fn}"();`,
    `CREATE OR REPLACE FUNCTION public.${ROLL_FENCE.fn}() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql;`,
    `CREATE OR REPLACE TRIGGER "${ROLL_FENCE.trigger}" BEFORE UPDATE ON "ApiKey" FOR EACH ROW EXECUTE FUNCTION f();`,
    `ALTER TRIGGER "${ROLL_FENCE.trigger}" ON "ApiKey" RENAME TO x;`,
    `ALTER TABLE "ApiKey" DISABLE TRIGGER ALL;`,
    `ALTER TABLE public."ApiKey" DISABLE TRIGGER "${ROLL_FENCE.trigger}";`,
  ])
    expect(dropsFence(statement), statement).toBe(true);
  expect(dropsFence('CREATE INDEX "ApiKey_projectId_idx" ON "ApiKey" ("projectId");')).toBe(false);
});

// #141: safeguards hold against older servers through raw SQL too. The last migration listed has the current bodies.
it('keeps the safeguard fences: never dropped, replaced or disabled by a later migration', () => {
  const own = ['20261223120000_export_evidence', '20261223130000_safeguard_fences'];
  const fences = [
    ['Project_safeguard_fence', 'logbird_project_safeguard_fence'],
    ['Project_deletion_fence', 'logbird_project_deletion_fence'],
    ['ExportLease_approval_fence', 'logbird_export_approval_fence'],
  ] as const;
  const names = fences.flat().join('|');
  const touches = (text: string) =>
    new RegExp(`(?:DROP|ALTER|REPLACE)[^;]*(?:${names})`, 'i').test(text) ||
    /ALTER\s+TABLE[^;]*"(?:Project|ExportLease)"[^;]*DISABLE\s+TRIGGER/i.test(text);
  const created = own.map(sql).join('\n');
  for (const [trigger, fn] of fences) {
    expect(created).toMatch(new RegExp(`CREATE (?:CONSTRAINT )?TRIGGER "${trigger}"`));
    expect(created).toContain(`FUNCTION ${fn}()`);
  }
  for (const migration of migrations.filter((m) => !own.includes(m))) expect(touches(sql(migration)), migration).toBe(false);
  expect(touches('DROP TRIGGER "Project_deletion_fence" ON "Project";')).toBe(true);
  expect(touches('ALTER TABLE "ExportLease" DISABLE TRIGGER ALL;')).toBe(true);
});

// Usage metering is a trigger Prisma doesn't model: without it every later month silently reads as no usage.
it('keeps the usage metering trigger: no later migration drops, disables or replaces it', () => {
  const createdIn = '20261223190000_workspace_usage';
  const metering =
    /(?:DROP|ALTER|REPLACE)\b[^;]*(?:IngestReceipt_meter_confirmed_events|logbird_meter_confirmed_events)|"IngestReceipt"[^;]*DISABLE\s+TRIGGER/i;
  expect(sql(createdIn)).toMatch(/CREATE TRIGGER "IngestReceipt_meter_confirmed_events" AFTER UPDATE ON "IngestReceipt"/);
  for (const migration of migrations) expect(metering.test(sql(migration)), migration).toBe(false);
  for (const statement of [
    'DROP TRIGGER "IngestReceipt_meter_confirmed_events" ON "IngestReceipt";',
    'CREATE OR REPLACE FUNCTION "logbird_meter_confirmed_events"() RETURNS trigger AS $$ BEGIN RETURN NULL; END $$ LANGUAGE plpgsql;',
    'ALTER TABLE "IngestReceipt" DISABLE TRIGGER ALL;',
  ])
    expect(metering.test(statement), statement).toBe(true);
});

// #373: what keeps a new project, key, safeguard, member or invitation out of a workspace that is being deleted.
it('keeps the workspace deletion fence: created once and never dropped, replaced or disabled by a later migration', () => {
  const createdIn = '20261223180000_account_and_workspace_deletion';
  const tables = ['Project', 'member', 'invitation', 'InviteLink', 'ApiKey', 'ProjectSafeguard'];
  const touches = (text: string) =>
    /(?:DROP|ALTER|REPLACE)[^;]*workspace_deletion_fence/i.test(text) ||
    new RegExp(`ALTER\\s+TABLE[^;]*"?\\b(?:${tables.join('|')})\\b"?[^;]*DISABLE\\s+TRIGGER`, 'i').test(text);
  for (const table of tables) expect(sql(createdIn)).toContain(`CREATE TRIGGER "${table}_workspace_deletion_fence" BEFORE INSERT`);
  for (const migration of migrations.filter((m) => m !== createdIn)) expect(touches(sql(migration)), migration).toBe(false);
  expect(touches('DROP TRIGGER "member_workspace_deletion_fence" ON member;')).toBe(true);
  expect(touches('CREATE OR REPLACE FUNCTION logbird_workspace_deletion_fence() RETURNS trigger AS $$ $$;')).toBe(true);
  expect(touches('ALTER TABLE member DISABLE TRIGGER USER;')).toBe(true);
  expect(touches('ALTER TABLE "Project" ADD COLUMN "x" TEXT;')).toBe(false);
});
