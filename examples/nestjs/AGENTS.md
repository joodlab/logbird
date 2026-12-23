# Audit events in this application

Instructions for coding agents and the people who review them. `src/audit.ts` holds the helpers, and the application
package holds the fields a history may show. Do not record events in any other way.

## When you add or change something that writes

1. **Entry point.** `AuditMiddleware` covers every HTTP route. Put `@UseGuards(SessionGuard)` on the controller, and take
   `@CurrentSession()` and `@CurrentAudit()` as parameters. Pass both to the provider that does the work.
2. **Tenant.** Take the tenant from `session` and put it in the `WHERE` of every query. Never read a tenant, actor or role
   from a header, the body or the URL.
3. **Transaction.** Read the row with `FOR UPDATE`, write it, and call
   `await transactionAudit(outbox, client, carrier)('thing.verb', {...})` before `COMMIT`. Get `carrier` from
   `await audit.carrier()` before the transaction starts.
4. **Nothing changed, nothing recorded.** A repeated request must find that there is nothing to do and skip the event.
5. **Background work.** Add the job after the commit, with `{ ...carrier, parentEventId: <id of the event that caused it> }`
   in its data and a job id made from the record. In the processor use `jobAudit` for failed attempts, and
   `transactionAudit` with `{ ...carrier, executor: { type: 'worker', id, jobId, attempt } }` for what it writes.
6. **Test.** Check that the event exists after success, and that neither the change nor the event exists after a rollback.

## Choose where an event goes

| The event is about | Use |
| --- | --- |
| A committed change | `transactionAudit` in that transaction |
| A refusal or a failed attempt that wrote nothing | `audit(...)`, with `outcome: 'denied'` or `'failure'` |

Never both for one change. If `@logbird/prisma` captures a model, do not also record that model by hand.

## Rules for `changes`

- `record` names the one record a change belongs to. If you do not know its id, leave `record` out. Its `version` is a
  value the write returned, never one you computed.
- Do not write `commit: { state: 'committed' }` yourself. `transactionAudit` adds it to what its transaction wrote. A
  method that returned, a `200` or an `await` that finished is not evidence of a commit.
- Add a field only to the list in `bookingChanges`. For free text and personal data record
  `before: '[redacted]', after: '[redacted]'`.
- Put no names, addresses, tokens, query strings or error messages in `metadata`. For an error use `summarizeError(error)`.

## NestJS

- Capture belongs in the middleware. Guards run before interceptors, so an interceptor never sees a refused request.
- Do not store `audit` or `session` in a singleton provider. Pass them as arguments.
- Keep `app.enableShutdownHooks()`. Without it, a SIGTERM loses the events still in memory.
- Microservice and WebSocket handlers have no HTTP middleware. Give them a carrier and use `jobAudit`.

## Check your work

```sh
pnpm typecheck && pnpm test
```

Then make one real request and search Logbird for its operation: the event, its job's attempts and the request event share
`context.operationId`.
