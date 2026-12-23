import { affectedRecords, commitMetadata, compareRecord, createEvidence, evidenceKnownAt, reconstruct, traceCause } from '@logbird/investigation';
import { collectEvidence } from '@logbird/investigation/collect';
import { executeRecovery, planRecovery } from '@logbird/investigation/recovery';
import type { EventInput } from '@logbird/sdk';
import type { ReadOptions } from '@logbird/sdk/read';
import { hotel, type Staff } from './hotel';
import { booking501, booking502, guest, rate, roomBlock, type scenario } from './scenario';

export interface Deployment {
  reader: ReadOptions;
  send(events: readonly EventInput[]): Promise<void>;
}
/** Harbor House numbers its versions, so it can order them across a gap. */
const compareVersions = (a: string, b: string) => Number(a) - Number(b);

/** Sends the day, investigates the wrong price, and recovers one booking. Returns every answer it got. */
export async function investigate({ reader, send }: Deployment, day: ReturnType<typeof scenario>) {
  const { scope, checkpoints, id, at } = day;
  const collect = async () =>
    createEvidence({
      ...(await collectEvidence(reader, { scope, records: [booking501, booking502, rate, roomBlock, guest] })),
      interpret: commitMetadata,
      checkpoints,
    });

  await send(day.early);
  const first = await collect();
  const knownThen =
    [...first.events.values()]
      .map((event) => event.receivedAt)
      .sort()
      .at(-1) ?? at(0);
  await send(day.late);
  const evidence = await collect();

  // Why is this total wrong, and what else did the same cause touch?
  const cause = traceCause(evidence, id('booking501_v2'));
  const impact = affectedRecords(evidence, id('rate_v3'));
  const beforeAndAfter = compareRecord(evidence, booking501, { time: at(50) }, { time: at(72) });

  // The same question about the rate, with what was known before the late event arrived and now.
  const rateThen = reconstruct(evidenceKnownAt(evidence, knownThen), rate, { time: at(64) }, { compareVersions });
  const rateNow = reconstruct(evidence, rate, { time: at(64) }, { compareVersions });
  const block = reconstruct(evidence, roomBlock);
  const guestNow = reconstruct(evidence, guest);

  // Recovery: a dry run first, then every way it can be refused, then one approved write.
  const mina: Staff = { id: 'usr_mina', tenant: scope.tenant, roles: ['recover', 'approve'] };
  const lars: Staff = { id: 'usr_lars', tenant: scope.tenant, roles: ['approve'] };
  const outsider: Staff = { id: 'usr_cedar', tenant: 'biz_cedar', roles: ['recover', 'approve'] };
  const app = hotel(scope, (event) => send([event]));
  const restore = (record: typeof booking501) =>
    planRecovery({ evidence, record, reverses: ['2'], restoreTo: { version: '1' }, current: app.current(record) });
  const plan = restore(booking501);
  const run = (principal: Staff, approval: string) => executeRecovery(app.host, { plan, principal, mode: 'apply', approval });

  const dryRun = await executeRecovery(app.host, { plan, principal: mina });
  const denied = await executeRecovery(app.host, { plan, principal: outsider });
  const unapproved = await run(mina, 'apr_none');
  const ownApproval = await run(mina, app.approve(mina, plan.digest));
  const approval = app.approve(lars, plan.digest);
  app.failNextWrite();
  const rolledBack = await run(mina, approval);
  const afterRollback = app.current(booking501);
  const applied = await run(mina, approval);
  const again = await run(mina, approval);

  const contested = restore(booking502);
  const contestedDryRun = await executeRecovery(app.host, { plan: contested, principal: mina });

  const recovered = reconstruct(await collect(), booking501);
  return {
    evidence,
    knownThen,
    cause,
    impact,
    beforeAndAfter,
    rateThen,
    rateNow,
    block,
    guestNow,
    plan,
    recovery: { dryRun, denied, unapproved, ownApproval, rolledBack, afterRollback, applied, again },
    contested,
    contestedDryRun,
    recovered,
  };
}
