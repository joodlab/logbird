using System;
using System.Linq;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;

namespace Logbird.EntityFrameworkCore.Tests;

/// <summary>What needs no database: the health document, the model and the settings.</summary>
public sealed class ContractTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 23, 9, 30, 0, 123, TimeSpan.Zero);

    private static CaptureHealth Judge(HealthFacts facts) => CaptureHealth.Judge(facts, "warehouse", TimeSpan.FromMinutes(5), TimeSpan.FromMinutes(30));

    [Fact]
    public void The_health_document_is_the_v1_contract_whatever_the_serializer_options()
    {
        var health = Judge(HealthFacts.Parse("""
            {"now":"2026-12-23T09:30:00.123456+00:00","empty":false,"pending":3,"never_attempted":1,"in_flight":0,"interrupted":1,"awaiting_receipt":1,
             "oldest_at":"2026-12-23T10:50:00.5+02:00","ready_since":"2026-12-23T09:20:00+00:00","last_attempt_at":"2026-12-23T09:29:00+00:00",
             "failures":[{"code":"ingest_http_error","status":401,"count":2},{"code":"ingest_timeout","status":null,"count":1}],
             "rejected":1,"oldest_rejected_at":"2026-12-23T09:00:00+00:00","codes":[{"code":"invalid_event","count":1}],"last_delivered_at":null}
            """));
        var expected = """
            {"schema":"logbird.capture-health.v1","source":"warehouse","checkedAt":"2026-12-23T09:30:00.123Z","status":"critical",
            "reasons":[{"code":"events_rejected","severity":"critical","count":1},{"code":"delivery_refused","severity":"critical","count":2},{"code":"backlog_delayed","severity":"critical","count":3}],
            "pending":{"count":3,"neverAttempted":1,"inFlight":0,"interrupted":1,"awaitingReceipt":1,"oldestAt":"2026-12-23T08:50:00.500Z","oldestAgeSeconds":2399,"lastAttemptAt":"2026-12-23T09:29:00.000Z",
            "failures":[{"code":"ingest_http_error","status":401,"count":2},{"code":"ingest_timeout","status":null,"count":1}]},
            "rejected":{"unresolved":1,"oldestAt":"2026-12-23T09:00:00.000Z","codes":[{"code":"invalid_event","count":1}]},
            "delivered":{"lastAt":null},"thresholds":{"warnAfterSeconds":300,"criticalAfterSeconds":1800}}
            """.ReplaceLineEndings(string.Empty);
        Assert.Equal(expected, JsonSerializer.Serialize(health));
        Assert.Equal(expected, JsonSerializer.Serialize(health, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseUpper }));
    }

    [Theory]
    [InlineData(299, CaptureHealthStatus.Ok)]
    [InlineData(300, CaptureHealthStatus.Warning)]
    [InlineData(1800, CaptureHealthStatus.Critical)]
    [InlineData(-5, CaptureHealthStatus.Ok)]
    public void A_backlog_is_judged_by_its_age(int seconds, CaptureHealthStatus status)
        => Assert.Equal(status, Judge(new HealthFacts { Now = Now, Pending = 1, OldestAt = Now.AddSeconds(-seconds), LastAttemptAt = Now }).Status);

    [Theory]
    [InlineData("ingest_http_error", 403, true)]
    [InlineData("ingest_redirect", 302, true)]
    [InlineData("ingest_http_error", 429, false)]
    [InlineData("ingest_http_error", 408, false)]
    [InlineData("ingest_http_error", 500, false)]
    [InlineData("ingest_timeout", null, false)]
    public void Only_an_answer_that_repeating_cannot_fix_is_a_refusal(string code, int? status, bool refused)
    {
        var health = Judge(new HealthFacts { Now = Now, Pending = 1, Failures = [new PendingFailure { Code = code, Status = status, Count = 1 }] });
        Assert.Equal(refused, health.Reasons.Any(reason => reason.Code == CaptureHealthReasonCode.DeliveryRefused));
    }

    [Theory]
    [InlineData("Outbox")]
    [InlineData("a\"; DROP TABLE x")]
    [InlineData("an_outbox_name_that_is_longer_than_41_chars")]
    public void The_table_name_is_checked(string table)
        => Assert.Throws<ArgumentException>(() => new ModelBuilder().AddLogbirdOutbox(table));

    [Fact]
    public void Settings_that_cannot_work_are_refused()
    {
        static void Refused(OutboxOptions options) => Assert.ThrowsAny<ArgumentException>(() => new AuditOutbox<DbContext>(() => throw new InvalidOperationException(), options));

        Refused(new OutboxOptions { BatchSize = 1001 });
        Refused(new OutboxOptions { Lease = TimeSpan.FromSeconds(30) });
        Refused(new OutboxOptions { CriticalAfter = TimeSpan.FromMinutes(1) });
        Refused(new OutboxOptions { IngestKey = "lb_ingest_fictional" });
        Refused(new OutboxOptions { Endpoint = new Uri("http://audit.example.com"), IngestKey = "lb_ingest_fictional" });
    }

    [Fact]
    public async System.Threading.Tasks.Task A_context_without_the_table_and_a_process_without_a_key_are_told_what_to_do()
    {
        using var outbox = new AuditOutbox<DbContext>(() => throw new InvalidOperationException(), new OutboxOptions());
        await using var db = new DbContext(new DbContextOptionsBuilder().UseNpgsql("Host=localhost").Options);
        Assert.Contains("AddLogbirdOutbox", Assert.Throws<InvalidOperationException>(() => outbox.Add(db, new AuditEvent("stock.received"))).Message, StringComparison.Ordinal);
        Assert.Equal(OutboxErrorCode.DeliveryNotConfigured, (await Assert.ThrowsAsync<OutboxException>(() => outbox.DrainAsync())).Code);
    }

    [Fact]
    public void The_option_defaults_are_recorded()
        => ApiBaseline.OptionDefaults.Verify("Logbird.EntityFrameworkCore", [typeof(OutboxOptions), typeof(RedactionOptions)]);
}
