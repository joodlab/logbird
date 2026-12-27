# Logbird MCP server

Lets an AI client investigate one scope of a Logbird audit history. It runs over stdio, only reads, and returns the event
ids behind each answer and what the events do not establish.

First released in 0.7.0. Install `@logbird/mcp`, `@logbird/agents` and `@logbird/sdk` at the same version from the
[GitHub Release tarballs](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs).
Check `npm view @logbird/mcp versions` before you install from npm. Use a folder of its own. Then point your AI client at that folder:

```json
{
  "mcpServers": {
    "logbird": {
      "command": "node",
      "args": ["/path/to/folder/node_modules/@logbird/mcp/dist/cli.mjs"],
      "env": {
        "LOGBIRD_ENDPOINT": "https://audit.example.com",
        "LOGBIRD_READ_KEY": "lb_read_…",
        "LOGBIRD_SCOPE": "{\"tenantId\":\"hotel-palm\"}"
      }
    }
  }
}
```

## Settings

| Variable | |
| --- | --- |
| `LOGBIRD_ENDPOINT` | Your Logbird address. Must be https, except on this machine |
| `LOGBIRD_READ_KEY` | A `scoped-read` key for the same scope. A project-wide `read` key works, but the client's configuration then holds a key that reads everything |
| `LOGBIRD_SCOPE` | JSON: `tenantId`, and optionally `target`, `actionPrefixes` and `mask`. See [the scope](https://github.com/joodlab/logbird/blob/master/docs/scoped-read-access.md#the-scope) |
| `LOGBIRD_LINKS` | Optional JSON list of [link destinations](https://github.com/joodlab/logbird/blob/master/packages/integrations/agents/README.md#links-to-your-observability-tools) |
| `LOGBIRD_CHANGE_VALUES` | `1` includes the before and after values of changes. Only field names are returned otherwise |
| `LOGBIRD_ALLOW_HTTP` | `1` allows http to another host, for a private network |

All masks (`ip`, `user_agent`, `actor_email`) apply unless `mask` names fewer. A wrong setting stops the server at start.

## Tools

| Tool | |
| --- | --- |
| `history_coverage` | The scope, masks, limits and how far back the history goes |
| `search_events` | Finds up to 50 events with a [Logbird query](https://github.com/joodlab/logbird/blob/master/docs/query-language.md), an actor, a record or an operation |
| `get_event` | One event and the events that caused it |
| `investigate_operation` | Up to about 200 events of one operation, with its [agent runs](https://github.com/joodlab/logbird/blob/master/packages/integrations/agents/README.md) summarized: request, tools, retries, approvals, outputs and cost |

There is no tool to write, approve, export or change the scope.

## How the scope holds

The server uses its key only to get a [viewer token](https://github.com/joodlab/logbird/blob/master/docs/scoped-read-access.md#viewer-tokens) for exactly the
configured scope and masks. Every read uses that token, so Logbird enforces the scope, whatever a tool call asks for. If
the key does not grant the scope, nothing is read. Each answer is then checked again: one event outside the scope, or
without its masks, discards the whole answer.

After you revoke the key, reads stop within 30 seconds.

## What reaches the model

Each event gives its id, times, action, outcome, description, actor, executor, records, changed field names and links.
Metadata and original payloads are not returned, except the agent fields that a run summary reads. Actor ids and names
are returned, and so is the text your application put in descriptions, so choose the scope with the AI provider in mind.

That text was written by your applications and their users. The server tells the model to treat it as data, which
does not make prompt injection impossible. This server can only read its scope, but other tools in the same client may
be able to act on what the model reads.

## What an answer can say

`uncertainty` lists what an answer does not establish, for example that a search covered only the last 24 hours, that more
events match, or that an operation was cut at its limit. Two entries matter most:

- `producer_reported`: events are what your applications reported. Logbird does not check them against your systems.
- `nothing_found`: no event matched in this scope and window. That does not show that nothing happened.

Text is cut to 256 characters, lists to 20 entries, and an answer to 100,000 characters. An answer says when events were left out.
