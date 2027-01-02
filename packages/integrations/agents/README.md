# Logbird for AI agents

Record what an AI agent did for a user: who asked, which agent and model ran, the tools it called, who approved what,
each retry, the records it changed, and what it cost.

```ts
import { agentAudit } from '@logbird/agents';

const audit = agentAudit({
  client: logbird,
  agent: { id: 'rate-assistant', version: '3.2.0' },
  model: { provider: 'example-ai', id: 'example-large', version: '2026-10' },
});

const run = audit.run({
  requestedBy: { type: 'user', id: session.userId },
  tenant: { id: session.hotelId },
  request: { type: 'room_rates.update', records: [{ type: 'room_rate', id: rateId }] },
});

const scope = { tool: 'rates.update', records: [{ type: 'room_rate', id: rateId }] };
const approvalId = run.requestApproval(scope);
// Your application asks a person, stores the decision and enforces it. Then:
run.recordApproval({ ...scope, approvalId, decision: 'approved', by: { type: 'user', id: manager.id } });

const call = run.tool({ name: 'rates.update', effect: 'write', approvalId, records: scope.records });
const saved = await call.attempt(() => updateRate(rateId, price));

run.output({
  record: { type: 'room_rate', id: rateId },
  state: 'committed',
  callId: call.callId,
  changedFields: ['price'],
  confirmation: { source: 'rates-db', at: saved.committedAt },
});
run.finish({ outcome: 'success', usage: { input: 1840, output: 212 } });
```

```sh
npm install --save-exact @logbird/agents@0.7.1 @logbird/sdk@0.7.1
# or
pnpm add --save-exact @logbird/agents@0.7.1 @logbird/sdk@0.7.1
```

Keep both packages on the same version. You can also use the [GitHub Release tarballs](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs).
[`examples/agents`](https://github.com/joodlab/logbird/tree/master/examples/agents)
runs it without services.

## It observes and never decides

Your application authorizes each call, asks for approval and performs every change. This package checks no permission.

- `approvalId` on a tool call says which approval you checked. It does not make the call approved.
- `success` on an attempt means the function returned. It says nothing about an approval or a committed change.
- An output is `committed` only with a `confirmation`: the system that confirmed it, and when. Without both it is
  recorded as `unknown`. Send it after the transaction committed.
- Recording never throws, and results and errors pass through untouched. Failures go to `onError`. Only `agentAudit()` and
  `audit.resume()` throw, for a bad configuration or carrier.
- Delivery is the SDK's: queued in memory, so a crash can lose events. Each `attempt` of a write also records that it
  started, so a lost end can be noticed.

## What is recorded

Ids, codes, counts, names and times. There is no field for a prompt, a model's reasoning, or a tool's input or output,
and properties the types do not name are not copied. A code, such as a tool name or an error code, must match
`[\w.:/@+#-]{1,128}`. A value that does not fit is left out and its field is named in `metadata.agent.omitted`.
Display names that contain `@` are left out too. Ids are sent as you give them, so do not use an email address as an id.

The user's request is a `type` that you define. To keep a short text as well, two things are needed: `captureRequestSummary: true`,
and `request.summary` with the policy the user agreed to. The text is cut to 500 characters, and email addresses, phone
numbers, IBANs and IPv4 addresses in it are redacted. That does not catch every personal detail.

| Action | Outcome | When |
| --- | --- | --- |
| `agent.run.started` | `unknown` | `audit.run()` |
| `agent.approval.requested` | `unknown` | `run.requestApproval()` |
| `agent.approval.decided` | `success` for `approved`, else `denied` | `run.recordApproval()`. The actor is who decided |
| `agent.tool.started` | `unknown` | Before each attempt of a tool with `effect: 'write'` |
| `agent.tool.attempted` | `success`, `failure` or `unknown` | After each attempt |
| `agent.tool.denied` | `denied` | `call.deny()`. The tool did not run |
| `agent.output.recorded` | `success` for `committed`, `failure` for `not_committed` and `rolled_back`, else `unknown` | `run.output()` |
| `agent.run.finished` | What you pass | `run.finish()` |

The actor is the person who asked, and the executor is the agent. Attempts of one call share `executor.jobId` and count up in
`executor.attempt`. All events of a run share an operation id: pass your own to group the run with the request and jobs
around it.

`cost.measured` is what a provider billed and needs a `source`. `cost.estimated` is what you calculated and needs a
`method`. They are stored apart.

## Other ways to call it

- `run.wrap(spec, execute, describe)` returns a tool function for an agent framework. It records one attempt per call.
  `describe` picks ids from the arguments. For a function that returns a stream, the attempt ends when the stream is returned.
- `call.record()` records an attempt you ran yourself.
- `run.carrier()` returns JSON to continue the run in another process with `audit.resume(carrier)`. Keep it on your
  server, because it names the requester. Attempt numbers start again there unless you pass `previousAttempts`.

## Read runs back

```ts
import { summarizeRuns } from '@logbird/agents/read';

const [run] = summarizeRuns(events); // events of one operation, from @logbird/sdk/read
```

The summary uses only the events you pass. `uncertainty` lists what they do not establish, with the ids of the events
concerned: an attempt without a result, a write without an approval, a success without a confirmed commit, a cost that is
only an estimate.

An approval counts for a call when it was decided before the call, for the same tool and for every record of the call.
Pass `tool` and `records` to `recordApproval` too, or the status is `unclear`.

## Links to your observability tools

```ts
import { createLinks } from '@logbird/agents/links';

const links = createLinks([
  { type: 'grafana', url: 'https://grafana.example.com', tempoUid: 'tempo' },
  { type: 'sentry', organization: 'hotel', project: 'rates' },
  { type: 'github', repository: 'hotel/rates' },
]);
links(event); // [{ kind: 'trace', destination: 'Grafana', url: '…' }, …]
```

There are no links until you name a destination. Hosts come only from this configuration, and an id from an event is used
only when it has the exact expected shape. Nothing is sent to these tools.

Links use the event's `context.traceId`, `metadata.error.eventId`, `metadata.deployment.commit` and
`metadata.deployment.release`. Pass `traceId` to `audit.run()`, `errorEventId` and `deployment` to `agentAudit()`.

| Destination | Links to | Basis of the URL |
| --- | --- | --- |
| `clickstack` | Trace | [ClickStack documentation](https://clickhouse.com/docs/clickstack/url-parameters.md) |
| `grafana` | Trace in Tempo | Explore URLs are documented. The Tempo query inside is not |
| `sentry` | Trace, error, release | Routes in Sentry's source, not in its documentation |
| `datadog` | Trace | Not documented by Datadog |
| `github` | Commit, release tag | Public GitHub pages |
| `template` | Any of them | Your own, such as `https://jaeger.example.com/trace/{traceId}` for an OpenTelemetry trace UI |

If a tool changes its URLs, use `template` with `{traceId}`, `{errorId}`, `{commit}` or `{release}`. A link shows that the
event names the id. The other tool may have sampled it out or deleted it.
