# Support cases

A support case keeps one investigation against a ticket: which customer, what was found, who may see it, and how it ended.
It works without MCP and without AI. The console screens are not built yet; the API, its contracts and the console's data
hooks (`apps/app/src/lib/api/cases.ts`) are.

Try it on fictional data, with the local services running:

```sh
pnpm demo:support
```

The demo runs in one process, in its own workspace and project, and removes both when it ends.

## From a reference to an answer

1. **Look up the reference.** `POST …/support/lookup` takes an email address, a booking reference or a transaction id and
   returns the tenants and environments it appears in. It matches tenant, record, actor (id or email) and operation ids
   exactly. It does not search metadata.
2. **Open a case** for one tenant and one environment, optionally about one record. These two never change: every later
   read happens inside them, whatever the query says.
3. **Ask.** `POST …/cases/:caseId/search` runs a question or your own query. The answer includes the query that was run.
4. **Follow an event.** `POST …/cases/:caseId/related` returns its stated causes and effects, the records its operation
   touched, and the attempts of its job.
5. **Add evidence**, read the two summaries, and resolve the case.

References, record ids and ticket ids travel in request bodies, never in a URL. A case link holds a project id and a case
id.

## Questions

A question is a form that compiles to a [Logbird query](query-language.md). Nothing interprets free text.

| Question | Asks |
| --- | --- |
| `record_history` | Everything recorded about a record |
| `changed` | What changed. With an end time: what changed before then |
| `value_changed` | Who changed a field, optionally from one exact value to another |
| `number_changed` | Who raised or lowered a number, such as a price |
| `did_action` | Who did one action, such as opening a customer record |
| `failures` | What failed. With an action: earlier failures of the same kind |
| `failed_after` | What failed in an operation after one of its actions succeeded, such as a payment |
| `automated` | Which changes a service, worker, schedule or script made |
| `on_behalf` | What people did on behalf of someone else |

- `q` is the query that found the events. Edit it and send it back as `q` instead of `question`.
- For `value_changed`, `number_changed` and `failed_after` the query finds more than the question asks. `matches.yes` names
  the events that meet the whole question. A query alone can match a field name in one change and a value in another
  (#410).
- `failed_after` runs in two steps. `firstStep` shows the first query, how many operations it found and whether that was
  all of them. It looks in at most 40 operations.
- `limits` says in words what the answer cannot show.

Save a question as a view: send `state.question` with exactly the query it compiles to. `failed_after` cannot be saved,
because one query does not hold it.

## Who can do what

| | Open | Change title, record, ticket and evidence; resolve; reopen | Share, assign, set visibility |
| --- | --- | --- | --- |
| Workspace owner or admin | yes | yes | yes |
| Person who opened it, assignee | yes | yes | yes |
| Shared with `edit` | yes | yes | no |
| Shared with `view` | yes | no | no |
| Other members | only when `visibility` is `project` | no | no |

- A case you may not open answers `404`, like one that does not exist.
- Access is read from the database on every request, and again under a lock for every change. Removing a grant, changing a
  role or leaving the workspace works at once. Someone who joins again does not get old cases back.
- Every change sends the `revision` it was based on. `409 case_changed` means someone else changed the case first.
- Workspace activity records each change with ids only, because every member can read it.

**A case restricts the investigation, not the events.** Every workspace member can already read every event of a project.
The case protects its title, ticket, notes, evidence selection and summaries.

## Evidence and retention

A case stores event ids, never event content. Summaries read the events again each time. An event past the project's
retention is left out, even when the cleanup has not run yet, and is reported as unavailable. Logbird does not say whether an
event is gone, belongs to another tenant, or never existed.

Resolving with `cause_confirmed`, `fixed` or `expected_behaviour` needs at least one event of the case that can still be
read. Reopening needs a note. The history keeps every earlier resolution with its outcome and event ids.

## Two summaries

**Internal** (`…/summaries/internal`) lists what each event states, with its id, and the gaps: missing evidence, no commit
statement, hidden values, no stated cause. `settlement` comes only from the application's own
[commit statement](investigation.md), never from `outcome: success`.

**Customer** (`…/summaries/customer`) describes an event only when all of these hold:

- it is evidence of the case and staff marked it `forCustomer`
- an admin allowed its action in the support settings
- it can still be read, and it is about the case's record

Its words are the admin's labels and Logbird's fixed sentences. A value appears only for a committed change, and only as a
plain number or as the admin's own word for it. Text from an event never appears: no names, ids, descriptions or notes.
The `review` part tells staff what was left out and why. Do not send it to the customer.

Logbird sends nothing. Copy `customer.text` into your reply.

```jsonc
// PATCH /api/projects/:projectId/support/settings (owner or admin)
{
  "ticketUrlTemplate": "https://support.example.com/tickets/{ticket}",
  "customerPolicy": {
    "actions": [
      {
        "action": "availability.changed",
        "label": "Room availability changed",
        "fields": [
          { "field": "rooms", "label": "Rooms available", "show": "number" },
          { "field": "status", "label": "Status", "show": { "closed": "Closed for sale" } }
        ]
      }
    ]
  }
}
```

Until an admin sets a policy, the customer summary describes nothing.

## Bounds

| Read | Limit |
| --- | --- |
| Search and lookup window | 30 days before `to`, unless you send `from` |
| Lookup | The latest 200 matching events. `complete: false` when there are more |
| Related evidence | 30 days either side of the event, 2 rounds, 40 reads, 200 events, 100 attempts, 20 seconds |
| Case | 100 events, 50 people |

Related evidence that met a limit says `complete: false` and gives the reasons.
