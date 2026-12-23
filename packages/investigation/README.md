# @logbird/investigation

Answers questions about a record's past from Logbird's audit history: what caused a change, what else it touched, what
a record held at a given time or version, how two points differ, and how to put a field back. Every answer cites the
events it rests on and names what it could not establish.

It is a private workspace package. The full guide, including how to connect your own event schema, is
[docs/investigation.md](../../docs/investigation.md). A runnable consumer is in
[examples/investigation](../../examples/investigation).

| Import | Runs | Holds |
| --- | --- | --- |
| `@logbird/investigation` | anywhere | `createEvidence`, `evidenceKnownAt`, `reconstruct`, `compareRecord`, `traceCause`, `affectedRecords`, `commitMetadata`. Pure functions. |
| `@logbird/investigation/collect` | server | `collectEvidence`: bounded reads through `@logbird/sdk/read`. |
| `@logbird/investigation/recovery` | server | `planRecovery` (pure) and `executeRecovery` (calls functions your application supplies). |

```ts
import { commitMetadata, createEvidence, reconstruct } from '@logbird/investigation';
import { collectEvidence } from '@logbird/investigation/collect';

const booking = { type: 'booking', id: 'bkg_501' };
const collected = await collectEvidence(
  { endpoint, readKey }, // a tenant-scoped read key, on your server
  { scope: { tenant: 'biz_harbor', environment: 'production' }, records: [booking] },
);
const evidence = createEvidence({ ...collected, interpret: commitMetadata });
const state = reconstruct(evidence, booking, { time: '2026-11-02T09:12:00.000Z' });
```

Run the checks with `pnpm --filter @logbird/investigation typecheck` and `pnpm --filter @logbird/investigation test`.
They need no services.
