using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
using Logbird.Delivery;

namespace Logbird.EntityFrameworkCore;

/// <summary>The worst reason of a <see cref="CaptureHealth"/> report.</summary>
[JsonConverter(typeof(SnakeCaseConverter<CaptureHealthStatus>))]
public enum CaptureHealthStatus
{
    /// <summary>No known problem. A backlog younger than the warning age is ok.</summary>
    Ok = 0,

    /// <summary>The backlog is late.</summary>
    Warning = 1,

    /// <summary>Someone must act, or events stay out of Logbird.</summary>
    Critical = 2,

    /// <summary>The outbox holds no event, which cannot be told apart from capture that never ran.</summary>
    NoData = 3,
}

/// <summary>Why a report is not ok.</summary>
[JsonConverter(typeof(SnakeCaseConverter<CaptureHealthReasonCode>))]
public enum CaptureHealthReasonCode
{
    /// <summary>Logbird refused events and nobody corrected, requeued or dismissed them.</summary>
    EventsRejected = 0,

    /// <summary>Logbird or a proxy refuses the requests: a bad key, a wrong endpoint or a body limit.</summary>
    DeliveryRefused = 1,

    /// <summary>Events are due and nothing tried to send any for the whole warning age: no drain is running.</summary>
    DrainStalled = 2,

    /// <summary>The oldest pending event is older than the warning or critical age.</summary>
    BacklogDelayed = 3,
}

/// <summary>
/// What an outbox reports about its own delivery: the <c>logbird.capture-health.v1</c> document of the TypeScript
/// <c>@logbird/outbox</c>. System.Text.Json writes it in that form whatever its options are.
/// It covers committed outbox rows only. It cannot see an action the application never recorded, or an event deleted
/// from Logbird later. Treat a missing, unreadable or old report as unknown, never as ok.
/// </summary>
public sealed class CaptureHealth
{
    internal CaptureHealth()
    {
    }

    /// <summary>The document version.</summary>
    [JsonPropertyName("schema")]
    public string Schema { get; } = "logbird.capture-health.v1";

    /// <summary>Which outbox this is: <see cref="OutboxOptions.Name"/>.</summary>
    [JsonPropertyName("source")]
    public required string Source { get; init; }

    /// <summary>The database clock when the report was read.</summary>
    [JsonPropertyName("checkedAt")]
    [JsonConverter(typeof(MillisecondConverter))]
    public required DateTimeOffset CheckedAt { get; init; }

    /// <summary>The worst reason.</summary>
    [JsonPropertyName("status")]
    public required CaptureHealthStatus Status { get; init; }

    /// <summary>Everything that is wrong.</summary>
    [JsonPropertyName("reasons")]
    public required IReadOnlyList<CaptureHealthReason> Reasons { get; init; }

    /// <summary>Committed events with no receipt.</summary>
    [JsonPropertyName("pending")]
    public required PendingEvents Pending { get; init; }

    /// <summary>Events Logbird refused.</summary>
    [JsonPropertyName("rejected")]
    public required RejectedEvents Rejected { get; init; }

    /// <summary>Receipts still in the outbox.</summary>
    [JsonPropertyName("delivered")]
    public required DeliveredEvents Delivered { get; init; }

    /// <summary>The ages this report was judged by.</summary>
    [JsonPropertyName("thresholds")]
    public required CaptureHealthThresholds Thresholds { get; init; }

    internal static CaptureHealth Judge(HealthFacts facts, string source, TimeSpan warnAfter, TimeSpan criticalAfter)
    {
        var warn = (long)warnAfter.TotalSeconds;
        var critical = (long)criticalAfter.TotalSeconds;

        // A long business transaction can commit a created_at that is later than this statement's clock.
        long? Age(DateTimeOffset? at) => at is { } time ? Math.Max(0, (long)Math.Floor((facts.Now - time).TotalSeconds)) : null;

        var oldestAge = Age(facts.OldestAt);
        var reasons = new List<CaptureHealthReason>();
        void Add(CaptureHealthReasonCode code, bool isCritical, long count)
            => reasons.Add(new CaptureHealthReason { Code = code, Severity = isCritical ? CaptureHealthStatus.Critical : CaptureHealthStatus.Warning, Count = count });

        if (facts.Rejected > 0)
        {
            Add(CaptureHealthReasonCode.EventsRejected, isCritical: true, facts.Rejected);
        }

        var refused = facts.Failures.Where(IsRefusal).Sum(failure => failure.Count);
        if (refused > 0)
        {
            Add(CaptureHealthReasonCode.DeliveryRefused, isCritical: true, refused);
        }

        // Events are due, yet nothing has tried to send any for the whole threshold: no drain is running.
        if (Age(facts.ReadySince) is { } sinceDue
            && Math.Min(sinceDue, Math.Min(Age(facts.LastAttemptAt) ?? long.MaxValue, Age(facts.LastDeliveredAt) ?? long.MaxValue)) >= warn)
        {
            Add(CaptureHealthReasonCode.DrainStalled, isCritical: true, facts.Pending);
        }

        if (oldestAge >= warn)
        {
            Add(CaptureHealthReasonCode.BacklogDelayed, oldestAge >= critical, facts.Pending);
        }

        return new CaptureHealth
        {
            Source = source,
            CheckedAt = facts.Now,
            Status = facts.Empty ? CaptureHealthStatus.NoData : reasons.Select(reason => reason.Severity).DefaultIfEmpty(CaptureHealthStatus.Ok).Max(),
            Reasons = reasons,
            Pending = new PendingEvents
            {
                Count = facts.Pending,
                NeverAttempted = facts.NeverAttempted,
                InFlight = facts.InFlight,
                Interrupted = facts.Interrupted,
                AwaitingReceipt = facts.AwaitingReceipt,
                OldestAt = facts.OldestAt,
                OldestAgeSeconds = oldestAge,
                LastAttemptAt = facts.LastAttemptAt,
                Failures = facts.Failures,
            },
            Rejected = new RejectedEvents { Unresolved = facts.Rejected, OldestAt = facts.OldestRejectedAt, Codes = facts.Codes },
            Delivered = new DeliveredEvents { LastAt = facts.LastDeliveredAt },
            Thresholds = new CaptureHealthThresholds { WarnAfterSeconds = warn, CriticalAfterSeconds = critical },
        };
    }

    /// <summary>An answer that repeating cannot fix: a bad key, a wrong endpoint, a body limit in a proxy.</summary>
    private static bool IsRefusal(PendingFailure failure)
        => failure.Code == DeliveryFailure.Redirect || failure.Status is >= 400 and < 500 and not 408 and not 429;
}

/// <summary>One thing that is wrong.</summary>
public sealed class CaptureHealthReason
{
    internal CaptureHealthReason()
    {
    }

    /// <summary>What is wrong.</summary>
    [JsonPropertyName("code")]
    public required CaptureHealthReasonCode Code { get; init; }

    /// <summary><see cref="CaptureHealthStatus.Warning"/> or <see cref="CaptureHealthStatus.Critical"/>.</summary>
    [JsonPropertyName("severity")]
    public required CaptureHealthStatus Severity { get; init; }

    /// <summary>Rejected or refused events. For the two backlog reasons, all pending events.</summary>
    [JsonPropertyName("count")]
    public required long Count { get; init; }
}

/// <summary>Committed events with no receipt.</summary>
public sealed class PendingEvents
{
    internal PendingEvents()
    {
    }

    /// <summary>All pending events.</summary>
    [JsonPropertyName("count")]
    public required long Count { get; init; }

    /// <summary>Never sent. Any other pending event may already be stored in Logbird.</summary>
    [JsonPropertyName("neverAttempted")]
    public required long NeverAttempted { get; init; }

    /// <summary>Being sent now.</summary>
    [JsonPropertyName("inFlight")]
    public required long InFlight { get; init; }

    /// <summary>Leases that expired without a result: the process stopped, or lost the database, while sending.</summary>
    [JsonPropertyName("interrupted")]
    public required long Interrupted { get; init; }

    /// <summary>Logbird is still settling an earlier write of these.</summary>
    [JsonPropertyName("awaitingReceipt")]
    public required long AwaitingReceipt { get; init; }

    /// <summary>When the oldest pending event was stored.</summary>
    [JsonPropertyName("oldestAt")]
    [JsonConverter(typeof(MillisecondConverter))]
    public required DateTimeOffset? OldestAt { get; init; }

    /// <summary>Its age.</summary>
    [JsonPropertyName("oldestAgeSeconds")]
    public required long? OldestAgeSeconds { get; init; }

    /// <summary>When a pending event was last sent.</summary>
    [JsonPropertyName("lastAttemptAt")]
    [JsonConverter(typeof(MillisecondConverter))]
    public required DateTimeOffset? LastAttemptAt { get; init; }

    /// <summary>Why events are still pending, from each one's last attempt.</summary>
    [JsonPropertyName("failures")]
    public required IReadOnlyList<PendingFailure> Failures { get; init; }
}

/// <summary>How many pending events have one last failure.</summary>
public sealed class PendingFailure
{
    [JsonConstructor]
    internal PendingFailure()
    {
    }

    /// <summary>A <see cref="DeliveryFailure"/> code.</summary>
    [JsonPropertyName("code")]
    public required string Code { get; init; }

    /// <summary>The HTTP status, when the server answered.</summary>
    [JsonPropertyName("status")]
    public required int? Status { get; init; }

    /// <summary>How many events.</summary>
    [JsonPropertyName("count")]
    public required long Count { get; init; }
}

/// <summary>Events Logbird refused. They are not in Logbird.</summary>
public sealed class RejectedEvents
{
    internal RejectedEvents()
    {
    }

    /// <summary>Those nobody corrected, requeued or dismissed.</summary>
    [JsonPropertyName("unresolved")]
    public required long Unresolved { get; init; }

    /// <summary>When the first of them was refused.</summary>
    [JsonPropertyName("oldestAt")]
    [JsonConverter(typeof(MillisecondConverter))]
    public required DateTimeOffset? OldestAt { get; init; }

    /// <summary>The rejection codes.</summary>
    [JsonPropertyName("codes")]
    public required IReadOnlyList<RejectionCount> Codes { get; init; }
}

/// <summary>How many unresolved rejected events have one code.</summary>
public sealed class RejectionCount
{
    [JsonConstructor]
    internal RejectionCount()
    {
    }

    /// <summary>The code, for example <c>invalid_event</c>.</summary>
    [JsonPropertyName("code")]
    public required string Code { get; init; }

    /// <summary>How many events.</summary>
    [JsonPropertyName("count")]
    public required long Count { get; init; }
}

/// <summary>Receipts still in the outbox.</summary>
public sealed class DeliveredEvents
{
    internal DeliveredEvents()
    {
    }

    /// <summary>The last one, or null.</summary>
    [JsonPropertyName("lastAt")]
    [JsonConverter(typeof(MillisecondConverter))]
    public required DateTimeOffset? LastAt { get; init; }
}

/// <summary>The ages a report was judged by.</summary>
public sealed class CaptureHealthThresholds
{
    internal CaptureHealthThresholds()
    {
    }

    /// <summary><see cref="OutboxOptions.WarnAfter"/> in seconds.</summary>
    [JsonPropertyName("warnAfterSeconds")]
    public required long WarnAfterSeconds { get; init; }

    /// <summary><see cref="OutboxOptions.CriticalAfter"/> in seconds.</summary>
    [JsonPropertyName("criticalAfterSeconds")]
    public required long CriticalAfterSeconds { get; init; }
}

/// <summary>What the health statement reads, before judging it.</summary>
internal sealed record HealthFacts
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };

    public static HealthFacts Parse(string json) => JsonSerializer.Deserialize<HealthFacts>(json, Json)!;

    public DateTimeOffset Now { get; init; }

    public bool Empty { get; init; }

    public long Pending { get; init; }

    public long NeverAttempted { get; init; }

    public long InFlight { get; init; }

    public long Interrupted { get; init; }

    public long AwaitingReceipt { get; init; }

    public DateTimeOffset? OldestAt { get; init; }

    public DateTimeOffset? ReadySince { get; init; }

    public DateTimeOffset? LastAttemptAt { get; init; }

    public IReadOnlyList<PendingFailure> Failures { get; init; } = [];

    public long Rejected { get; init; }

    public DateTimeOffset? OldestRejectedAt { get; init; }

    public IReadOnlyList<RejectionCount> Codes { get; init; } = [];

    public DateTimeOffset? LastDeliveredAt { get; init; }
}

/// <summary>Writes an enum as the contract's snake_case names.</summary>
internal sealed class SnakeCaseConverter<T>() : JsonStringEnumConverter<T>(JsonNamingPolicy.SnakeCaseLower, allowIntegerValues: false)
    where T : struct, Enum;

/// <summary>Writes a time as UTC with exactly three decimals, as the contract requires.</summary>
internal sealed class MillisecondConverter : JsonConverter<DateTimeOffset>
{
    public override DateTimeOffset Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options) => reader.GetDateTimeOffset();

    public override void Write(Utf8JsonWriter writer, DateTimeOffset value, JsonSerializerOptions options)
        => writer.WriteStringValue(value.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));
}
