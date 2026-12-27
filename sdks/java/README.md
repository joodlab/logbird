# Logbird for Java

Prepare, deliver and read Logbird audit events from a Java 17+ backend.

> **A local development snapshot, not on Maven Central.** Build it from this repository. The API can still change.

The SDK is small on purpose: it has no queue and never retries on its own. You store the events, normally in the
transaction of the change they describe, and decide when to send them. [`examples/spring-boot`](../../examples/spring-boot)
is a complete application that does this with Spring Boot and PostgreSQL.

## Install

```sh
mvn -f sdks/java/pom.xml install   # Maven 3.9+, JDK 17+
```

```xml
<dependency>
  <groupId>com.joodlab.logbird</groupId>
  <artifactId>logbird-sdk</artifactId>
  <version>0.1.0-SNAPSHOT</version>
</dependency>
```

Its only dependency is Jackson 3 (`tools.jackson.core:jackson-databind`), which works next to Jackson 2.

## Prepare an event

```java
EventPreparer preparer = new EventPreparer(Redaction.defaults().alsoKeys("email", "phone"));

PreparedEvent event = preparer.prepare(AuditEvent.builder("booking.confirmed")
    .actor(Actor.user(staff.id(), staff.name()))      // from the login, never from the request
    .tenant(new Tenant(hotel.id(), hotel.name()))     // same
    .target("booking", booking.id())
    .change(Change.of("status", "held", "confirmed"))
    .operationId(operationId)
    .build());
```

`prepare` fixes the id (a UUIDv7 unless you set one), the time and the redacted JSON. Store `event.id()` and `event.body()`
and send exactly those on every attempt. Logbird keeps one event per id and refuses other content under the same id.

It throws a `LogbirdException` for an event that Logbird would refuse: a blank action, an unusable id, more than 256 KB. It
also refuses values nested deeper than 500 levels.
Inside a transaction, that also stops the business write.

### Redaction

Redaction runs in `prepare`, so secrets reach neither your database nor Logbird. It follows the default rules of the
TypeScript and .NET SDKs:

- Values under keys that contain `password`, `secret`, `token`, `otp`, `apiKey`, `authorization`, `cookie`, `credential` or
  `privateKey`, at any depth, and both values of a change to such a field.
- Secrets recognized inside text: bearer and basic credentials, JWTs, known API key formats, private keys, passwords in
  URLs, payment card numbers.

`alsoKeys` adds names, matched anywhere in a key. Names, emails, phone numbers and IP addresses are **kept** unless you add
their keys. Ids are always kept, and so is text over 65,536 characters that has no secret key. Record only values you
chose: never whole entities or request bodies.

### Changes to several records

```java
Change.of("state", "dirty", "clean").record("room", "12", room.version())
```

`record` says which record a change belongs to. `commit("committed", transactionId)` says what you checked about the write;
leave it out when you checked nothing. Servers up to 0.6.1 keep both in the original payload only.

## Deliver

```java
LogbirdClient logbird = new LogbirdClient(LogbirdOptions.of(URI.create("https://audit.example.com"), ingestKey));
Delivery delivery = logbird.deliver(events); // 1 to 1000 events, one request
```

`delivery.outcomes()` has one entry per event, in order:

| Outcome | Meaning | What to do |
| --- | --- | --- |
| `Delivered` | Logbird stored it, now or earlier | Mark it done |
| `Rejected` | Logbird refused its content, with a code | Keep it and look at it. The same bytes give the same answer. |
| `Unsettled` | No confirmation. **It may already be stored.** | Send the same id and body again |

One answer can hold all three. A timeout, a lost connection, a `5xx`, a bad key and a `200` from something that is not
Logbird all leave events `Unsettled`; `delivery.problem()` says why, and `delivery.retryAfter()` how long Logbird asked you
to wait. `deliver` does not throw for any of these.

A request holds at most `LogbirdClient.MAX_BATCH_BYTES`, counting one more byte per event. A larger one is answered `413`.

## Read a tenant's history

```java
LogbirdReader reader = new LogbirdReader(LogbirdOptions.of(endpoint, readKey));

ReadScope scope = ReadScope.tenant(hotel.id()).target("booking", booking.id()).mask(Mask.IP, Mask.ACTOR_EMAIL);
ViewerToken token = reader.mintToken(scope, Duration.ofMinutes(5));
HistoryPage page = reader.history(token, HistoryQuery.all());
```

Logbird enforces the scope on every request, whatever `q` says. The reader has no unscoped read. Check first that the
signed-in person may see the record, and take the tenant from the login.

A read that fails throws. Don't show it as an empty history.

`HistoryQuery.all()` covers all time. To page, pass `page.nextCursor()` to `cursor(…)` and keep everything else the same.
You may reuse a token until `expiresAt`. More: [scoped read access](../../docs/scoped-read-access.md).

## Connection

- The endpoint must use `https`. Plain `http` works for the local machine, or with `LogbirdOptions.insecure` on a private
  network you trust with the key.
- `timeout` bounds one whole request, 30 seconds by default.
- Redirects are never followed and proxies never used, because both would see the key. There is no setting for a proxy yet.
- `LogbirdClient`, `LogbirdReader` and `EventPreparer` are thread-safe. Create one of each.

## Not included

An in-memory queue, webhook verification, change comparison, facets, exports and single-event reads. For the last three,
call the [HTTP API](../../docs/SPEC.md#5-server-api).

## Tests

```sh
mvn -f sdks/java/pom.xml verify
node sdks/java/check-version.mjs   # after changing the version
```

The redaction tests read the fixture that the TypeScript and .NET SDKs share, and run every case that uses the default
rules.
