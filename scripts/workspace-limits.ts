/**
 * Shows or sets one workspace's monthly limits. Its own limits replace its plan, and a plan replaces the server defaults
 * (WORKSPACE_MONTHLY_*_LIMIT), always for both metrics. Takes effect on the next request. The change is recorded in the
 * workspace's activity without its figures: every member reads that, and limits are for owners. This command prints them.
 *
 *   node --env-file=.env --import tsx scripts/workspace-limits.ts WORKSPACE_ID
 *   … WORKSPACE_ID --events 100000 --queries unlimited
 *   … WORKSPACE_ID --clear        (no limits of its own)
 *   … WORKSPACE_ID --plan ID      (one of WORKSPACE_PLANS)
 *   … WORKSPACE_ID --plan none
 */
import { parseArgs } from 'node:util';
import { parseWorkspacePlans } from '@logbird/contracts';
import { prisma, storeAuditEvent } from '@logbird/database';

const usage = 'Usage: workspace-limits.ts WORKSPACE_ID [--events N|unlimited --queries N|unlimited | --clear | --plan ID|none]';
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { events: { type: 'string' }, queries: { type: 'string' }, clear: { type: 'boolean' }, plan: { type: 'string' } },
});
const [organizationId] = positionals;
const setting = values.events !== undefined || values.queries !== undefined;
const changesAsked = [setting, values.clear, values.plan !== undefined].filter(Boolean).length;
// Both or neither: a half-set limit would silently make the other metric unlimited.
if (!organizationId || positionals.length !== 1 || changesAsked > 1 || (setting && (values.events === undefined || values.queries === undefined)))
  throw new Error(usage);
const parse = (value: string) => {
  if (value === 'unlimited') return null;
  if (!/^\d{1,15}$/.test(value)) throw new Error(usage);
  return BigInt(value);
};
const text = (value: bigint | null | undefined) => (value === undefined ? 'not set' : value === null ? 'unlimited' : String(value));

const plans = parseWorkspacePlans(process.env.WORKSPACE_PLANS_ENABLED === 'true', process.env.WORKSPACE_PLANS);
const configured = (id: string) => plans.some((plan) => plan.id === id);
if (values.plan !== undefined && values.plan !== 'none' && !configured(values.plan))
  throw new Error('This plan is not configured. Set WORKSPACE_PLANS_ENABLED=true and add it to WORKSPACE_PLANS.');

const own = setting ? { monthlyEvents: parse(values.events ?? ''), monthlyQueries: parse(values.queries ?? '') } : undefined;
try {
  await prisma.$transaction(async (tx) => {
    const [workspace] = await tx.$queryRaw<{ name: string }[]>`SELECT "name" FROM "organization" WHERE "id" = ${organizationId} FOR UPDATE`;
    if (!workspace) throw new Error('No such workspace.');
    const where = { organizationId };
    const state = async () => {
      const limit = await tx.workspaceLimit.findUnique({ where });
      const plan = await tx.workspacePlan.findUnique({ where });
      return { events: text(limit?.monthlyEvents), queries: text(limit?.monthlyQueries), plan: plan?.planId ?? 'none' };
    };
    const before = await state();
    const updatedAt = new Date();
    if (own) await tx.workspaceLimit.upsert({ where, create: { organizationId, ...own, updatedAt }, update: { ...own, updatedAt } });
    if (values.clear) await tx.workspaceLimit.deleteMany({ where });
    if (values.plan === 'none') await tx.workspacePlan.deleteMany({ where });
    else if (values.plan !== undefined) {
      const data = { planId: values.plan, updatedAt };
      await tx.workspacePlan.upsert({ where, create: { organizationId, ...data }, update: data });
    }
    const after = await state();
    const changes = (['events', 'queries', 'plan'] as const)
      .map((field) => ({ field, before: before[field], after: after[field] }))
      .filter((change) => change.before !== change.after);
    if (changes.length)
      await storeAuditEvent(
        `ws:${organizationId}`,
        {
          action: 'organization.limits_updated',
          description: `Changed the monthly limits of ${workspace.name}. Its owners can see them.`,
          actor: { type: 'system', id: 'operator', name: 'Server operator' },
          executor: { type: 'cli', id: 'workspace-limits' },
          targets: [{ type: 'organization', id: organizationId, name: workspace.name }],
        },
        tx,
      );
    // An assigned plan that is not configured has no effect.
    console.log(JSON.stringify({ workspaceId: organizationId, ...after, planInEffect: configured(after.plan), changes }));
  });
} finally {
  await prisma.$disconnect();
}
