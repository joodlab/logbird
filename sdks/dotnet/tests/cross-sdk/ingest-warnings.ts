// Run from the repository root with pnpm exec tsx sdks/dotnet/tests/cross-sdk/ingest-warnings.ts.
// EntityIdTests feeds this same response to the .NET client on a subset retry.
import { deepStrictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import { ingestResponseSchema } from '../../../../packages/contracts/src/events';
import { acknowledge } from '../../../../packages/sdk/src/acknowledgement';

const response = ingestResponseSchema.parse(JSON.parse(readFileSync('sdks/dotnet/tests/Logbird.Tests/Fixtures/ingest-warnings.json', 'utf8')));
const actual = acknowledge(response, response.ids, false)?.warnings;
deepStrictEqual(
  actual?.map(({ eventId, ingestCode, reason, sent, indexed, limit, cut }) => [eventId, ingestCode, reason, sent, indexed, limit, cut]),
  [
    ['evt-second', 'targets_truncated', 'Extra targets', 70, 64, 64, undefined],
    ['evt-second', 'changes_truncated', 'Extra changes', 300, 256, 256, undefined],
    ['evt-second', 'change_fields_truncated', 'Long field names', undefined, undefined, 256, 2],
    ['evt-second', undefined, 'Adjusted timestamp', undefined, undefined, undefined, undefined],
  ],
);
