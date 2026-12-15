# Logbird for ASP.NET Core

Audit logging for ASP.NET Core applications, built on [`Logbird`](https://github.com/joodlab/logbird/tree/master/sdks/dotnet). Every audit
event recorded through `IAuditLog` during a request gets its context filled in: who (the signed-in user), which tenant,
the client IP and user agent, and request, trace and operation ids. Recording never throws into the request and never
waits for the network; it runs your configure callback, the resolvers and the event's serialization on the request
thread, so keep those fast.

With the Logbird repository checked out at `../logbird`, run this from your application project directory.

```sh
dotnet add reference ../logbird/sdks/dotnet/src/Logbird.AspNetCore/Logbird.AspNetCore.csproj
```

If your trusted NuGet feed carries `Logbird.AspNetCore`, you can use `dotnet add package Logbird.AspNetCore` instead.

```csharp
using Logbird.AspNetCore;

builder.Services.AddLogbird(builder.Configuration.GetSection("Logbird"));   // Endpoint, IngestKey, ...

var app = builder.Build();
app.UseLogbird();

app.MapPut("/invoices/{id}", (string id, IAuditLog audit) =>
{
    // ... save the change, then:
    audit.Record("invoice.updated", e => e.Target("invoice", id).Change("status", "draft", "sent"));
    return Results.NoContent();
});
```

```json
{ "Logbird": { "Endpoint": "https://audit.example.com", "IngestKey": "lb_ingest_...", "RedactKeys": "email,phone" } }
```

- **Actor and tenant** come from the user's claims when the event is recorded: `sub` or `NameIdentifier` for the actor
  id, `name` for the name, `tenant_id` for the tenant, read only from the request's authenticated primary identity.
  Change the claim types, or supply `ResolveActor`, `ResolveTenant` and `ResolveImpersonator`, in
  `AddLogbird(..., configureRequests: r => ...)`. An event recorded from inside a resolver is recorded without running
  the resolvers again.
- **What the event sets wins.** Only empty (`null`) fields are filled. To leave a field out, remove its flag:
  `audit.Record("report.exported", fill: AuditFill.All & ~AuditFill.Ip)`. `LogbirdRequestOptions.Fill` sets the default
  for calls that pass no `fill`; a call's own value replaces it.
- **Configure callbacks** must complete synchronously; prepare anything asynchronous before calling `Record`. If the
  callback throws, the half-built event is not recorded and is reported through `OnDrop` as `Invalid`. A prepared
  `AuditEvent` passed to `Record` is copied and never changed.
- **Correlation headers**: the trace id comes from the request's trace context, which ASP.NET Core builds from a
  well-formed inbound `traceparent` (W3C Trace Context). Any caller can send one, so a trace id is a correlation hint,
  not identity, and a `trace:` search should be read that way; an ingress that must not trust it should strip or
  overwrite the header. `X-Logbird-Operation` and `X-Request-Id` (up to 256 characters; a longer
  value is ignored, never cut) only when you turn on `UseOperationHeader` and `UseRequestIdHeader`, both off by default:
  any caller can send these headers, so enable them only behind a trusted ingress that sets them itself or strips or
  overwrites what a client sent. Otherwise each request gets a new operation id and its `TraceIdentifier` as request
  id. A request re-executed by an exception handler keeps its first operation id.
- **Background jobs**: capture `audit.Carrier(parentEventId)` when you enqueue work, store it in the job payload
  (`carrier.ToJson()` and `AuditCarrier.FromJson(json)` work in trimmed and AOT apps, or include `AuditCarrier` in your
  own source-generated context), and record from the worker with
  `factory.ForJob(carrier, jobId, attempt)`. The worker's events inherit the carrier's parties and operation. Jobs
  without a carrier get a system actor. `job.Carrier()` uses a parent set in the job's scope, if present. Use
  `job.Carrier(eventId)` when an event caused the next job. To carry one event's own actor or
  operation, adjust it with `carrier with { ... }`. Its `ToString()` prints no values, but a structured logger that
  serializes its properties would print the user and tenant ids, so do not log carriers.
- **Shutdown**: a hosted service sends what is queued when the host stops, within `ShutdownTimeout` (10 seconds by
  default) and the host's own `HostOptions.ShutdownTimeout` (30 seconds by default), whichever ends first. When the
  host's budget ends first, Logbird stops sending at once and reports each event not yet delivered through `OnDrop` as
  `Shutdown` (and in `Stats`) on a background thread, without holding the host; a process that exits immediately
  afterwards may not finish that report. Hosted services stop in reverse
  order of registration: call `AddLogbird` before registering hosted services that record events while they stop.
- **HTTP client**: Logbird sends through the named `HttpClient` "Logbird" from `IHttpClientFactory`. Its default handler
  never follows redirects; if you replace the primary handler, set `AllowAutoRedirect = false` on yours. The factory's
  request loggers are removed from this client, so it never logs requests or their headers (the ingest key is in the
  `Authorization` header). If you add a logger to it yourself, that logger can see the headers.
- **Configuration errors** fail at startup (inside `AddLogbird`) and name the setting, never its value. Call
  `AddLogbird` once; later calls do not change the registered client.
- **Direct tracking**: events sent with `ILogbirdClient.Track` are not filled in; use `IAuditLog` for request context.
  `IAuditLog` records through the registered `ILogbirdClient`, so a fake registered before `AddLogbird` receives its
  events in tests. `IAuditLog` itself drops an event it cannot build or copy: a `null` event, a throwing configure
  callback, a prepared event whose pre-copy check (depth, and a lower bound of the size) already finds it over Logbird's
  limits, or a prepared event that cannot be copied (for example JSON with duplicate property names). Every other event
  goes to the registered client, which applies its own limits. Its own drops are reported by Logbird's own client even
  when another client records, under the same rules as any drop that client reports: nothing is reported or counted with
  `Enabled = false`; on Logbird's own flow, where `Track` counts events as `Filtered` (for example inside `BeforeSend`,
  `OnDrop` or `OnError`), they are only counted as `Filtered`; and an `OnDrop` notification skipped because the callback
  backlog is full is counted as lost (see the core README). The container hands out `ILogbirdClient` only; Logbird
  disposes its client itself at shutdown.

## Set context for a request or job

```csharp
audit.Set(new AuditScope
{
    Tenant = new AuditTenant(tenantId),
    Metadata = new JsonObject { ["regionCode"] = regionCode },
    Context = new AuditScopeContext { ParentEventId = precedingActionId },
});
audit.Record("invoice.updated", e => e.Target("invoice", invoiceId));
var carrier = audit.Carrier();
```

`Set` captures its values immediately for later `Record` and `Carrier` calls on the request or job. Per-event
values win, followed by scoped values, resolvers and request or carrier context, then `LogbirdRequestOptions.Defaults`.
A party resolver that returns null or throws falls back to the configured default. Resolver exceptions are reported.
Metadata merges by top-level key. Use `Set(new AuditScope { RemoveMetadataKey = "regionCode" })` to remove
the scoped override and reveal any configured default. Keys supplied in the same patch apply after removal.
A JSON null is a value. Each event supplies its own targets. Operation, request and trace ids are assigned
by the request or job. Use `ParentEventId = null` in the scope to suppress an inherited parent for later events and
carriers. A bad value or a combined snapshot above 64 KiB reports `capture_failed` through `OnError` and preserves
the last successful scope. Custom logs can advertise scope support through `SupportsScope`. The default `Set` implementation is a no-op.
Clears apply to the current request or job. Carriers omit null fields and carry no metadata or clear markers.
A job consuming a carrier can therefore apply its own defaults.

Setting `Context.Client` to null on an event or scope suppresses client fallback. At delivery the SDK omits
invalid client fields individually with `client_invalid`. Browser and OS names allow 128 UTF-16 code units,
versions and device categories allow 64. The 1 MiB pre-copy event guard runs before invalid client or geo fields
are removed.

## Record request summaries and edge geo

```csharp
builder.Services.AddLogbird(builder.Configuration.GetSection("Logbird"), configureRequests: r =>
{
    r.AutoTrack = new RequestAuditOptions { AsParent = true };
    r.Geo = AuditGeoPreset.Vercel;
});
```

`AutoTrack` captures `http.<method>` summaries for POST, PUT, PATCH and DELETE by default. `Methods` ignores case.
Set `UseRouteTemplate = true` to record only the matched template, such as `/orders/{id}`, and omit the path
when no template is available. This keeps path parameters out of the summary.
By default the summary contains the URI path including `PathBase`, without the query, plus the status, duration in milliseconds
and count of explicit audit recording calls. Normal empty responses use the handler's HTTP status. An exception or
request abort produces a failure without a response status. An HTTP status of 400 or higher also produces a failure.
Exceptions continue up the pipeline unchanged. Error summaries carry an identifier-like name and, if available, an
identifier or boxed integer from `Exception.Data["code"]` or `Exception.Data["Code"]`. Large integers are sent as
exact JSON digits and can exceed JavaScript's safe integer range. Set `IncludeErrorMessage` to include up to 256
characters of the message.

`AsParent` reserves a summary id and an operation id at request start. Other events use the summary id as the
default parent. The summary keeps the reserved id through `BeforeSend`. It remains a root and uses the request
start timestamp in parent mode and the finish timestamp otherwise. Under queue pressure, a child can reach
Logbird while its summary is dropped. The `Skip` predicate runs before the handler in parent mode and after it
otherwise.

Logbird queues the summary when the ASP.NET Core request pipeline returns to its middleware. The response body
may already have reached the client by then. `FlushAsync()` covers the events already queued when it is called,
so a flush triggered by receipt of the response body can finish before the summary is queued. The running client
then sends the summary on its normal background delivery schedule. To include the summary in a specific flush,
wait for the server pipeline to finish before calling `FlushAsync()`.

Use `AuditGeoPreset.Cloudflare` for `CF-IPCountry`, or `Vercel` for the country, region and city headers. Configure
this only at a trusted edge that strips or rewrites incoming values. Country is normalized to upper case. Edge
values `XX` and `T1` are omitted. Vercel region and city are URI-decoded and capped at 128 characters. Invalid
fields are omitted with `geo_invalid`. Location text with a lone UTF-16 surrogate is omitted as invalid. You can
provide `ResolveGeo` or set location per scope or event. Setting
event `Context.Geo` to null suppresses fallbacks. Removing `AuditFill.Ip` disables automatic location fill.

See the [`Logbird` package README](https://github.com/joodlab/logbird/tree/master/sdks/dotnet) for options, failure
handling, redaction, reading the trail and verifying webhooks.
