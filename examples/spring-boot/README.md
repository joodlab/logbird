# Spring Boot example

A small hotel booking API with an audit trail, built on the [Java SDK](../../sdks/java/README.md). Everything in it is
fictional.

| Pattern | Where |
| --- | --- |
| Actor and tenant come from the login | `AuditTrail` |
| The event is written in the transaction of the change | `BookingService`, `Outbox.add` |
| Secrets are redacted before the event is stored | `AuditConfiguration`, `logbird.redact-keys` |
| Delivery retries in the background until Logbird answers | `OutboxDelivery`, `Outbox` |
| Staff see a booking's history through your server | `BookingHistory` |

## Run it

You need JDK 17+, Maven 3.9+, a PostgreSQL database and a Logbird project with an ingest key and a read key.

```sh
mvn -f sdks/java/pom.xml install
mvn -f examples/spring-boot/pom.xml package -DskipTests

export SPRING_DATASOURCE_URL=jdbc:postgresql://127.0.0.1:5432/bookings
export SPRING_DATASOURCE_USERNAME=… SPRING_DATASOURCE_PASSWORD=…
export LOGBIRD_ENDPOINT=http://127.0.0.1:4601
export LOGBIRD_INGEST_KEY=… LOGBIRD_READ_KEY=…
export DEMO_PASSWORD=…   # you choose it; for lina, omar (Azure Hotels) and noor (Cedar Inn)

java -jar examples/spring-boot/target/logbird-example-spring-boot-1.0.0-SNAPSHOT.jar --spring.profiles.active=demo
```

It creates the tables `booking` and `logbird_outbox`. In another terminal, with the same `DEMO_PASSWORD`:

```sh
B=http://127.0.0.1:4750/api/bookings; J='content-type: application/json'
curl -s -u lina:$DEMO_PASSWORD $B -H "$J" -d '{"room":"Garden","night":"2027-02-01"}'
ID=…   # the id it returned
curl -s -u omar:$DEMO_PASSWORD -X PUT $B/$ID/door-code -H "$J" -d '{"doorCode":"4711"}'
curl -s -u lina:$DEMO_PASSWORD -X POST $B/$ID/confirm
curl -s -u omar:$DEMO_PASSWORD $B/$ID/history                         # three events, door code redacted
curl -s -u noor:$DEMO_PASSWORD -o /dev/null -w '%{http_code}\n' $B/$ID/history   # another hotel: 404
```

Things to try:

- **Rollback.** Hold the same room and night twice and confirm both. The second answers `409`: PostgreSQL refuses it at
  commit, when its event was already written, and the event disappears with it.
- **Outage.** Stop Logbird, confirm a booking, start Logbird again. The booking succeeds, `/history` answers `503`, and the
  event arrives by itself.

## How delivery behaves

| Logbird's answer | The event |
| --- | --- |
| Stored | `delivered` |
| Refused | `rejected` with the code, logged as an error, never retried |
| No answer, or not settled yet | Stays `pending`. The same bytes go out again after 1 second, doubling up to 5 minutes, or after `Retry-After`. |

- An event can be stored although no answer arrived. Sending it again does not duplicate it.
- If an instance dies while sending, its events are free again after `logbird.outbox.lease`.
- `/history` shows an event once it is delivered, normally a few seconds after the change.
- Order of delivery is not guaranteed. Logbird sorts by the time of the event.

## Before production

**Identity**

- Remove the `demo` profile and resolve `Staff` from your identity provider. A login that is not `Staff` gets `403`.
- Turn CSRF protection back on if browsers sign in with cookies or Basic.
- Behind a reverse proxy, set `server.forward-headers-strategy=native` and make sure only the proxy can reach the
  application. Without it the recorded IP is the proxy's; without the second part, clients can forge it.

**Secrets**

- Keep both keys in your secret store. The read key can read the whole project, so it must never reach a browser.
- Use `https` for `LOGBIRD_ENDPOINT`. The application does not start with plain `http` to another host.
- Review `logbird.redact-keys` against your own field names. Names and free text are not redacted by
  default.

**Database**

- Move `schema.sql` to your migration tool and set `spring.sql.init.mode=never`.
- Outbox rows hold names and IP addresses. Protect and back them up like the bookings.
- Delete delivered rows on a schedule:

  ```sql
  DELETE FROM logbird_outbox WHERE state = 'delivered' AND settled_at < now() - interval '30 days';
  ```

**Operation**

- Keep `lease` longer than `request-timeout`, and `await-termination-period` longer too. Give the container at least that
  long to stop.
- Any number of instances can deliver at once.
- Alert on this query. `oldest_pending_seconds` over a few minutes means that Logbird is unreachable, a key is wrong or
  nothing is delivering. `rejected` needs a person.

  ```sql
  SELECT count(*) FILTER (WHERE state = 'pending') AS pending,
         extract(epoch FROM now() - min(created_at) FILTER (WHERE state = 'pending')) AS oldest_pending_seconds,
         count(*) FILTER (WHERE state = 'rejected') AS rejected
  FROM logbird_outbox;
  ```

- Correct a rejected event by recording a new one with `parentEventId` set to the old id. Don't edit the stored row.
- Every history request mints a token. Logbird allows 600 a minute per key and 300 reads a minute per tenant by default.
  Cache the token per scope if you need more.

## What it does not cover

- Someone who can write to the database can still change a booking without an event.
- Refused requests, such as another hotel's booking, are not recorded.
- Work outside a request, such as a scheduled job, needs its own actor: `AuditTrail` refuses to guess one.

## Tests

```sh
mvn -f examples/spring-boot/pom.xml test
```

They need `SPRING_DATASOURCE_*` and use a temporary schema, dropped at the end. The tests against a real Logbird run only
with `LOGBIRD_IT_ENDPOINT`, `LOGBIRD_IT_INGEST_KEY` and `LOGBIRD_IT_READ_KEY` of a disposable project, and are skipped
otherwise.
