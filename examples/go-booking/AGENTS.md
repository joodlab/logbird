# Audit events in this application

Instructions for coding agents and the people who review them.

## When you add or change something that writes

1. **Tenant.** Take it from `currentSession(ctx)` and name it in the `WHERE` of every query. Never read a tenant, an actor or a
   role from a header, the body or the URL.
2. **Transaction.** In `inTransaction`, read the row with `FOR UPDATE`, write it, and call `h.outbox.Enqueue(ctx, tx, event)`.
   Return its error, which rolls back.
3. **Nothing changed, nothing recorded.** A repeated request must find that there is nothing to do.
4. **Background work.** Store the job in the same transaction with `logbird.FromContext(ctx)` and the id of the event. Give each
   attempt its context with `scope.Job(...)`. Do not start a goroutine from a handler: its work is lost in a crash.
5. **Refusals and failures.** With no change to record, use `EnqueueStandalone` with `Outcome: "denied"` or `"failure"`.
6. **Test.** Check that the event exists after success, and that neither the change nor the event exists after a rollback.

## Rules for events

- Add a field only to `bookingChanges`. For free text and personal data record `"[redacted]"` on both sides.
- `Record.Version` is a value the write returned, never one you computed.
- Do not set `Commit` yourself. `Enqueue` states it for what its transaction wrote.
- Put no names, addresses, tokens or error texts in `Metadata`. Record a code.
- `ErrUnsettled` and a failed `Drain` do not mean that an event is lost, and a `200` does not mean that it arrived.

## Rules for reading

- Only the server holds `LOGBIRD_READ_KEY`, and `RecordQuery.TenantID` is the session's tenant.
- Copy the fields a user may see into `historyEntry`. Do not pass on a stored event.
- When Logbird cannot be read, answer with an error and never with an empty history.

## Check your work

```sh
gofmt -l . && go vet . && go test .
```
