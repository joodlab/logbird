using System;
using System.Net.Http;
using Logbird.Delivery;

namespace Logbird.EntityFrameworkCore;

/// <summary>Settings for <see cref="AuditOutbox{TContext}"/>.</summary>
public sealed class OutboxOptions
{
    /// <summary>Your Logbird origin, as in <see cref="LogbirdOptions.Endpoint"/>. A process that only stores events can leave it out.</summary>
    public Uri? Endpoint { get; set; }

    /// <summary>A project ingest key. A process that only stores events can leave it out.</summary>
    public string? IngestKey { get; set; }

    /// <summary>See <see cref="LogbirdOptions.AllowInsecureHttp"/>.</summary>
    public bool AllowInsecureHttp { get; set; }

    /// <summary>
    /// Sends the requests, for example through a proxy. The outbox does not dispose it. It must not follow redirects. When
    /// null, the outbox owns a client that follows no redirects and uses no proxy.
    /// </summary>
    public HttpClient? HttpClient { get; set; }

    /// <summary>Names this outbox in health reports. Defaults to the table name.</summary>
    public string? Name { get; set; }

    /// <summary>The default <see cref="AuditEvent.Environment"/>, for example <c>production</c>.</summary>
    public string? Environment { get; set; }

    /// <summary>The default <see cref="AuditEvent.Source"/>.</summary>
    public string? Source { get; set; }

    /// <summary>Applied before an event is stored, so the table holds only redacted JSON. On by default.</summary>
    public RedactionOptions Redaction { get; set; } = new();

    /// <summary>
    /// Receives, on the thread that stores the event, the warnings of <see cref="EventPreparer"/>. By default they are logged.
    /// </summary>
    public Action<LogbirdEventWarning>? OnWarning { get; set; }

    /// <summary>Events per request, 1 to 1000. Defaults to 100.</summary>
    public int BatchSize { get; set; } = 100;

    /// <summary>Bounds one delivery request. Defaults to 30 seconds, at most 5 minutes.</summary>
    public TimeSpan RequestTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>
    /// How long a crashed drain keeps its events from others. Defaults to <see cref="RequestTimeout"/> plus 30 seconds, and
    /// must exceed <see cref="RequestTimeout"/> by at least one second.
    /// </summary>
    public TimeSpan? Lease { get; set; }

    /// <summary>How often the hosted worker looks for due events. Defaults to 5 seconds.</summary>
    public TimeSpan PollInterval { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>The age of the oldest pending event at which health turns to a warning. Defaults to 5 minutes.</summary>
    public TimeSpan WarnAfter { get; set; } = TimeSpan.FromMinutes(5);

    /// <summary>The age at which health turns critical. Defaults to 30 minutes, or <see cref="WarnAfter"/> when that is longer.</summary>
    public TimeSpan? CriticalAfter { get; set; }

    internal void Validate()
    {
        ArgumentNullException.ThrowIfNull(Redaction);
        Between(BatchSize, 1, EventSender.MaxEvents, nameof(BatchSize));
        Between(RequestTimeout, TimeSpan.FromMilliseconds(1), TimeSpan.FromMinutes(5), nameof(RequestTimeout));
        Between(EffectiveLease, RequestTimeout + TimeSpan.FromSeconds(1), TimeSpan.FromHours(1), nameof(Lease));
        Between(PollInterval, TimeSpan.FromMilliseconds(100), TimeSpan.FromHours(1), nameof(PollInterval));
        Between(WarnAfter, TimeSpan.FromSeconds(1), TimeSpan.FromDays(365), nameof(WarnAfter));
        Between(EffectiveCriticalAfter, WarnAfter, TimeSpan.FromDays(365), nameof(CriticalAfter));
    }

    internal TimeSpan EffectiveLease => Lease ?? RequestTimeout + TimeSpan.FromSeconds(30);

    internal TimeSpan EffectiveCriticalAfter => CriticalAfter ?? (WarnAfter > TimeSpan.FromMinutes(30) ? WarnAfter : TimeSpan.FromMinutes(30));

    private static void Between<T>(T value, T min, T max, string name)
        where T : IComparable<T>
    {
        if (value.CompareTo(min) < 0 || value.CompareTo(max) > 0)
        {
            throw new ArgumentOutOfRangeException(name, $"{name} must be from {min} to {max}.");
        }
    }
}
