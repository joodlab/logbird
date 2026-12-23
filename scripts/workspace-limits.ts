/**
 * Shows or sets one workspace's monthly limits. Its own limits replace the server defaults (WORKSPACE_MONTHLY_*_LIMIT)
 * for both metrics. Takes effect on the next request. The change is recorded in the workspace's activity without its
 * figures: every member reads that, and limits are for owners. This command prints them.
 *
 *   node --env-file=.env --import tsx scripts/workspace-limits.ts WORKSPACE_ID
 *   … WORKSPACE_ID --events 100000 --queries unlimited
 *   … WORKSPACE_ID --clear        (back to the server defaults)
 */
import { parseArgs } from 'node:util';
import { prisma, storeAuditEvent } from '@logbird/database';

const usage = 'Usage: workspace-limits.ts WORKSPACE_ID [--events N|unlimited --queries N|unlimited | --clear]';
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { events: { type: 'string' }, queries: { type: 'string' }, clear: { type: 'boolean' } },
});
const [organizationId] = positionals;
const setting = values.events !== undefined || values.queries !== undefined;
// Both or neither: a half-set limit would silently make the other metric unlimited.
if (!organizationId || positionals.length !== 1 || (setting && (values.clear || values.events === undefined || values.queries === undefined)))
  throw new Error(usage);
const parse = (value: string) => {
  if (value === 'unlimited') return null;
  if (!/^\d{1,15}$/.test(value)) throw new Error(usage);
  return BigInt(value);
};
const text = (value: bigint | null | undefined) => (value === undefined ? 'server default' : value === null ? 'unlimited' : String(value));

try {
  const next = setting ? { monthlyEvents: parse(values.events ?? ''), monthlyQueries: parse(values.queries ?? '') } : undefined;
  await prisma.$transaction(async (tx) => {
    const [workspace] = await tx.$queryRaw<{ name: string }[]>`SELECT "name" FROM "organization" WHERE "id" = ${organizationId} FOR UPDATE`;
    if (!workspace) throw new Error('No such workspace.');
    const before = await tx.workspaceLimit.findUnique({ where: { organizationId } });
    if (next) {
      const data = { ...next, updatedAt: new Date() };
      await tx.workspaceLimit.upsert({ where: { organizationId }, create: { organizationId, ...data }, update: data });
    } else if (values.clear) await tx.workspaceLimit.deleteMany({ where: { organizationId } });
    const after = next ?? (values.clear ? undefined : (before ?? undefined));
    const changes = (['monthlyEvents', 'monthlyQueries'] as const)
      .map((field) => ({ field, before: text(before?.[field]), after: text(after?.[field]) }))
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
    console.log(
      JSON.stringify({
        workspaceId: organizationId,
        events: text(after?.monthlyEvents),
        queries: text(after?.monthlyQueries),
        changes,
      }),
    );
  });
} finally {
  await prisma.$disconnect();
}
