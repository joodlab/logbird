# AI agent example

A fictional hotel lets an assistant change room rates. A manager approves one change and rejects another. The example
records both, then starts the Logbird MCP server as its own process and asks it what happened.

From the repository root, after `pnpm install`:

```sh
pnpm --filter @logbird/example-agents start
```

It needs no services and calls no model. A script takes the model's place, and `fictional-logbird.ts` stands in for Logbird
on this machine, with the server's own event normalizer, query parser and masks.

| In the scenario | What the investigator shows |
| --- | --- |
| Omar approves a rate of 195 | The approval, who gave it, and that it covers this tool and this rate |
| The first write times out, the second commits | One tool call with a failed attempt and a retry |
| The hotel's database confirms the change | An output that is `committed`, confirmed by `hotel-rates-db` |
| A billed and an estimated cost | Both, kept apart |
| Omar rejects a rate of 90 | A tool call that was denied and never ran. The rate in the hotel's store is unchanged |
| Another hotel in the same project | Nothing (checked in `example.test.ts`) |

`hotel.ts` is the application's side: its rates, its approval rule and its write. The rule is enforced there, not by
Logbird. `scenario.ts` records the events and `investigator.ts` starts the MCP server.

## Against a real server

Set these to a disposable project. The read key must be a `read` key for the project, because each run uses a new tenant id:

```sh
LOGBIRD_URL=http://127.0.0.1:4601 LOGBIRD_INGEST_KEY=lb_ingest_... LOGBIRD_READ_KEY=lb_read_... \
  pnpm --filter @logbird/example-agents start
```

The example does not delete its events afterwards.
