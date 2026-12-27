using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using Logbird.Delivery;

namespace Logbird.Tests;

/// <summary>Freezing an event to stable bytes and sending it once: what an outbox builds on.</summary>
public sealed class DurableDeliveryTests
{
    private static readonly Uri Endpoint = new("https://audit.example.com/base");

    private static AuditEvent Booking() => new("booking.confirmed")
    {
        Id = "evt_1",
        OccurredAt = new DateTimeOffset(2026, 12, 1, 10, 0, 0, TimeSpan.Zero),
        Actor = AuditActor.User("usr_1", name: "Lina Fictional"),
        Targets = { new AuditTarget("booking", "b_1") },
        Changes = { new AuditChange("status", "held", "confirmed").AttributedTo(new ChangeRecord("booking", "b_1") { Version = "4" }) },
        Metadata = { ["note"] = "غرفة 🛏 \u0000 \ud800", ["apiToken"] = "fictional-secret" },
    };

    [Fact]
    public async Task A_prepared_event_is_what_the_client_sends()
    {
        var server = new FakeServer();
        using var http = new HttpClient(server);
        await using (var client = new LogbirdClient(new LogbirdOptions { Endpoint = Endpoint, IngestKey = "lb_ingest_fictional", Environment = "test", Source = "hotel" }, http))
        {
            client.Track(Booking());
        }

        var prepared = new EventPreparer(environment: "test", source: "hotel").Prepare(Booking());
        Assert.Equal("evt_1", prepared.Id);
        Assert.Equal(server.Requests.Single().RawEvents.Single(), prepared.Json);
        Assert.DoesNotContain("fictional-secret", prepared.Json);
        Assert.Contains("\"record\":{\"type\":\"booking\",\"id\":\"b_1\",\"version\":\"4\"}", prepared.Json);
    }

    [Fact]
    public void A_missing_id_and_time_are_fixed_once_and_the_event_is_not_changed()
    {
        var auditEvent = new AuditEvent("booking.confirmed");
        var prepared = new EventPreparer().Prepare(auditEvent);
        var json = JsonNode.Parse(prepared.Json)!;
        Assert.Equal(prepared.Id, (string?)json["id"]);
        Assert.NotNull((string?)json["occurredAt"]);
        Assert.Null(auditEvent.Id);
        Assert.Null(auditEvent.OccurredAt);
        Assert.Equal("evt_2", new EventPreparer().Prepare(new AuditEvent("a") { Id = " evt_2\n" }).Id);
    }

    public static TheoryData<string, string> Refused => new()
    {
        { "blank id", "id" },
        { "long id", "id" },
        { "NUL id", "id" },
        { "surrogate id", "id" },
        { "no action", "action" },
        { "large", "256 KB" },
        { "huge", "1 MiB" },
    };

    [Theory]
    [MemberData(nameof(Refused))]
    public void An_event_Logbird_would_refuse_throws_without_quoting_it(string name, string reason)
    {
        var auditEvent = name switch
        {
            "blank id" => new AuditEvent("a") { Id = " " },
            "long id" => new AuditEvent("a") { Id = new string('x', 257) },
            "NUL id" => new AuditEvent("a") { Id = "a\0b" },
            "surrogate id" => new AuditEvent("a") { Id = "a\ud800" },
            "no action" => new AuditEvent(" "),
            "large" => new AuditEvent("a") { Metadata = { ["text"] = new string('x', 256 * 1024) } },
            _ => new AuditEvent("a") { Metadata = { ["text"] = new string('x', 2 * 1024 * 1024) } },
        };
        var error = Assert.Throws<ArgumentException>(() => new EventPreparer().Prepare(auditEvent));
        Assert.Contains(reason, error.Message);
        Assert.DoesNotContain("xx", error.Message);
    }

    [Fact]
    public void Warnings_are_reported_and_the_event_is_kept()
    {
        var warnings = new List<LogbirdEventWarning>();
        var auditEvent = Booking();
        auditEvent.Tenant = new AuditTenant(" azure ");
        auditEvent.Context.Geo = new AuditGeo { Country = "not a country" };
        var prepared = new EventPreparer(onWarning: warnings.Add).Prepare(auditEvent);
        Assert.Equal(2, warnings.Count);
        Assert.Equal("geo_invalid", warnings[0].Reason);
        Assert.Contains("tenant.id", warnings[1].Reason);
        Assert.DoesNotContain("not a country", prepared.Json);
    }

    [Theory]
    [InlineData("""{"b":[1.50,true,null],"a":"é"}""", """{"a":"\u00e9","b":[15e-1,true,null]}""", true)]
    [InlineData("""{"n":-0}""", """{"n":0.0}""", true)]
    [InlineData("""{"n":12345678901234567890}""", """{"n":12345678901234567891}""", false)]
    [InlineData("""{"n":100}""", """{"n":1E+2}""", true)]
    [InlineData("""{"n":1}""", """{"n":"1"}""", false)]
    [InlineData("""{"n":null}""", """{}""", false)]
    [InlineData("""[1,2]""", """[2,1]""", false)]
    [InlineData("""[1]""", """[1,2]""", false)]
    public void Content_is_compared_by_value(string sent, string stored, bool same)
    {
        using var payload = JsonDocument.Parse(stored);
        Assert.Equal(same, new PreparedEvent("evt", sent).HasSameContent(payload.RootElement));
    }

    private static async Task<(string Outcomes, DeliveryAttempt Attempt)> SendAsync(string[] ids, HttpStatusCode status, string answer, string? retryAfter = null)
    {
        using var http = new HttpClient(new FakeServer().ThenStatus(status, answer, retryAfter));
        using var sender = new EventSender(Endpoint, "lb_ingest_fictional", httpClient: http);
        var attempt = await sender.SendAsync(ids.Select(id => new PreparedEvent(id, "{\"id\":\"" + id + "\"}")).ToArray());
        return (string.Join(" ", attempt.Outcomes.Select(outcome => outcome.State + (outcome.RejectionCode ?? string.Empty) + string.Join("+", outcome.Warnings))), attempt);
    }

    [Theory]
    [InlineData("""{"accepted":2,"ids":["a","b"],"rejected":[],"warnings":[{"index":1,"reason":"cut","code":"targets_truncated"},{"index":1,"reason":"time"}]}""", "Delivered Deliveredtargets_truncated+adjusted", null)]
    [InlineData("""{"accepted":1,"ids":["a"],"rejected":[{"index":1,"reason":"r","code":"invalid_event"}]}""", "Delivered Rejectedinvalid_event", null)]
    [InlineData("""{"accepted":1,"ids":["a"],"rejected":[{"index":1,"reason":"r","code":"a new code"}]}""", "Delivered Rejected", null)]
    [InlineData("""{"accepted":0,"ids":[],"rejected":[{"index":0,"reason":"r","code":"unverified_after_parse_failure"},{"index":1,"reason":"r","code":"invalid_event"}]}""", "Unsettled Rejectedinvalid_event", "ingest_unacknowledged")]
    [InlineData("""{"accepted":1,"ids":["a"],"rejected":[]}""", "Delivered Unsettled", "ingest_unacknowledged")]
    [InlineData("""{"accepted":2,"ids":["a"],"rejected":[]}""", "Unsettled Unsettled", "ingest_unacknowledged")]
    [InlineData("""{"accepted":3,"ids":["a","b","c"],"rejected":[]}""", "Unsettled Unsettled", "ingest_unacknowledged")]
    [InlineData("""{"accepted":2,"ids":["a","b"],"rejected":[{"index":1,"reason":"r","code":"invalid_event"}]}""", "Unsettled Rejectedinvalid_event", "ingest_unacknowledged")]
    [InlineData("""{"accepted":2,"ids":["a","b"]}""", "Unsettled Unsettled", "ingest_unacknowledged")]
    [InlineData("""<html>signed in</html>""", "Unsettled Unsettled", "ingest_unacknowledged")]
    public async Task Only_an_answer_that_names_an_event_settles_it(string answer, string outcomes, string? failure)
    {
        var (actual, attempt) = await SendAsync(["a", "b"], HttpStatusCode.Accepted, answer);
        Assert.Equal(outcomes, actual);
        Assert.Equal(failure, attempt.Failure?.Code);
    }

    [Fact]
    public async Task Two_events_with_one_id_are_settled_only_together()
    {
        Assert.Equal("Unsettled Unsettled", (await SendAsync(["a", "a"], HttpStatusCode.Accepted, """{"accepted":1,"ids":["a"],"rejected":[]}""")).Outcomes);
        Assert.Equal("Delivered Delivered", (await SendAsync(["a", "a"], HttpStatusCode.Accepted, """{"accepted":2,"ids":["a","a"],"rejected":[]}""")).Outcomes);
    }

    [Theory]
    [InlineData(""" "indices":[1],"eventIds":["b"]""", "Delivered Unsettled Rejectedinvalid_event")]
    [InlineData(""" "indices":[1],"eventIds":["c"]""", "Unsettled Unsettled Rejectedinvalid_event")]
    [InlineData(""" "indices":[],"eventIds":[]""", "Unsettled Unsettled Rejectedinvalid_event")]
    [InlineData(""" "indices":[2],"eventIds":["c"]""", "Unsettled Unsettled Rejectedinvalid_event")]
    [InlineData(""" "eventIds":["b"]""", "Unsettled Unsettled Rejectedinvalid_event")]
    public async Task A_503_settles_only_what_its_details_account_for(string positions, string outcomes)
    {
        var details = """{"accepted":1,"ids":["a"],"rejected":[{"index":2,"reason":"r","code":"invalid_event"}],"warnings":[],""" + positions + "}";
        var (actual, attempt) = await SendAsync(["a", "b", "c"], HttpStatusCode.ServiceUnavailable, """{"error":{"code":"ingest_pending","message":"m","details":""" + details + "}}", retryAfter: "7");
        Assert.Equal(outcomes, actual);
        Assert.Equal("ingest_pending", attempt.Failure!.Code);
        Assert.Equal(TimeSpan.FromSeconds(7), attempt.RetryAfter);
    }

    [Theory]
    [InlineData(302, "ingest_redirect")]
    [InlineData(401, "ingest_http_error")]
    [InlineData(413, "ingest_http_error")]
    [InlineData(429, "ingest_http_error")]
    [InlineData(500, "ingest_http_error")]
    [InlineData(503, "ingest_http_error")]
    public async Task An_error_leaves_every_event_unsettled(int status, string code)
    {
        // A body that claims receipts does not count with an error status.
        var (outcomes, attempt) = await SendAsync(["a"], (HttpStatusCode)status, """{"accepted":1,"ids":["a"],"rejected":[]}""");
        Assert.Equal("Unsettled", outcomes);
        Assert.Equal(code, attempt.Failure!.Code);
        Assert.Equal(status, (int?)attempt.Failure.StatusCode);
    }

    [Fact]
    public async Task One_call_makes_one_request_with_the_stored_bytes()
    {
        var server = new FakeServer();
        using var http = new HttpClient(server);
        using var sender = new EventSender(Endpoint, "lb_ingest_fictional", httpClient: http);
        var events = new[] { new EventPreparer().Prepare(Booking()), new PreparedEvent("evt_9", "{ \"id\": \"evt_9\" }") };
        await sender.SendAsync(events);
        var request = Assert.Single(server.Requests);
        Assert.Equal("{\"events\":[" + events[0].Json + "," + events[1].Json + "]}", request.Text);
        Assert.Equal("https://audit.example.com/base/v1/events", request.Request.RequestUri!.ToString());
        Assert.Equal("Bearer lb_ingest_fictional", request.Header("Authorization"));
        Assert.Equal("subset", request.Header("Logbird-Retry"));
        Assert.Equal("dotnet/" + LogbirdClient.Version, request.Header("X-Logbird-SDK"));
        await Assert.ThrowsAsync<ArgumentException>(() => sender.SendAsync([]));
    }

    [Fact]
    public async Task A_timeout_is_a_result_and_a_cancellation_is_not()
    {
        var never = new TaskCompletionSource<HttpResponseMessage>();
        using var http = new HttpClient(new FakeServer { Fallback = _ => never.Task });
        PreparedEvent[] events = [new("evt_1", "{}")];
        using (var hasty = new EventSender(Endpoint, "lb_ingest_fictional", TimeSpan.FromMilliseconds(50), httpClient: http))
        {
            var attempt = await hasty.SendAsync(events);
            Assert.Equal("ingest_timeout", attempt.Failure!.Code);
            Assert.Null(attempt.Failure.StatusCode);
        }

        using var sender = new EventSender(Endpoint, "lb_ingest_fictional", httpClient: http);
        using var cancel = new CancellationTokenSource(50);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => sender.SendAsync(events, cancel.Token));
    }
}
