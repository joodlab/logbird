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
- One event can hold several changes, of several records. The query pairs each value with its field
  (`change.before:"status:approved"`), but "from" and "to" can still come from two changes, and `record:` matches the event,
  not the change. `matches.yes` names the events where **one change** meets the whole question: field, both values and
  record. An event that only `data` holds is not proof.
- `matches.undecided` names events that leave it open: a hidden value, a change that does not say which record it
  belongs to, or a cut change list. `matches` is null when the query alone is exact, and for an edited query, which is not
  checked.
- A value is compared exactly, spaces included. A mask such as `****1111` is never a match.
- `failed_after` runs in two steps. `firstStep` shows the first query, how many operations it found and whether that was
  all of them. It looks in at most 40 operations.
- `limits` says in words what the answer cannot show.

Save a question as a view: send `state.question` with exactly the query it compiles to. A view saved before that query
changed keeps running its old query and is returned without `question`; save the question again to get the new one. `failed_after` cannot be saved,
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

While a [retention pause](export-evidence.md#retention-lock-and-retention-pause) holds, the retention policy removes
nothing, so a case still reads evidence that is past it. It can only read what is still stored: events deleted before the
pause are gone, and ClickHouse deletes every event 3,650 days after Logbird received it, paused or not. When the pause is
released, evidence past retention is unavailable at once.

Resolving with `cause_confirmed`, `fixed` or `expected_behaviour` needs at least one event of the case that can still be
read. Reopening needs a note. The history keeps every earlier resolution with its outcome and event ids.

## Two summaries

Both read the record and the commit [stated on each change](investigation.md), and the event's own `metadata.commit`. A
change counts only for the record it belongs to:

| The event | What a case about one of its records shows |
| --- | --- |
| Names the record on the change, or names only one record | The change, with its own commit state |
| Changed another record too | Nothing of the other change. Gap `other_record` |
| Does not settle which record, or masks its id | No values. Gap `record_not_stated` |
| Contradicts itself, or another event of the case about the same commit id | `conflicting`: never confirmed. Gap `conflicting_statements` |
| Has two committed changes that disagree on a field, at one stated version or in one event | Both to the team, none to the customer. Gap `conflicting_values` |

**Internal** (`…/summaries/internal`) lists what each event states, with its id, and the gaps: missing evidence, no commit
statement, hidden values, no stated cause. Every change has its own `settlement` and `record`. The event's `settlement` is
`mixed` when they differ. It never comes from `outcome: success`.

**Customer** (`…/summaries/customer`) describes an event only when all of these hold:

- it is evidence of the case and staff marked it `forCustomer`
- an admin allowed its action in the support settings
- it can still be read, and at least one of its changes belongs to the case's record

Its words are the admin's labels and Logbird's fixed sentences. A value appears only when that very change of the case's
record is committed, nothing in the case disagrees with it, and it is a plain number or has the admin's own word. An
event with other, unconfirmed changes is "partly confirmed". In a case without a record, everything
described has to be about one record. Otherwise the reply gives no values and says that its entries are about more than one
item, because it could not say which one a value belongs to. Set the case's record to get them. Text from an event never appears: no names, ids, descriptions or notes.
The `review` part tells staff what was left out and why, also for each value (`valuesWithheld`). Do not send it to the customer.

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

Related evidence lists what its events leave open in `gaps`, for all the records they name. Contradictions are only found
among the events that were read: the case's evidence for a summary, the related events here.

Related evidence that met a limit says `complete: false` and gives the reasons.
