using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;

namespace Logbird;

/// <summary>
/// A delivery problem reported through <see cref="LogbirdOptions.OnError"/> and the logger. It is never thrown into
/// your code by <c>Track</c>, <c>FlushAsync</c> or disposal. Messages never contain event data or keys.
/// </summary>
public class LogbirdDeliveryException : Exception
{
    /// <summary>Creates the exception.</summary>
    /// <param name="message">A safe description.</param>
    public LogbirdDeliveryException(string message)
        : base(message)
    {
    }

    /// <summary>Creates the exception with the HTTP status the server answered.</summary>
    /// <param name="message">A safe description.</param>
    /// <param name="statusCode">The HTTP status.</param>
    public LogbirdDeliveryException(string message, HttpStatusCode statusCode)
        : base(message)
    {
        StatusCode = statusCode;
    }

    /// <summary>Creates the exception with the underlying network error.</summary>
    /// <param name="message">A safe description.</param>
    /// <param name="innerException">The underlying error.</param>
    public LogbirdDeliveryException(string message, Exception innerException)
        : base(message, innerException)
    {
    }

    /// <summary>The HTTP status, when the server answered.</summary>
    public HttpStatusCode? StatusCode { get; }
}

/// <summary>A server adjustment to a stored event, delivered through <see cref="LogbirdOptions.OnWarning"/>.</summary>
public sealed class LogbirdIngestWarning
{
    internal LogbirdIngestWarning(string eventId, int index, string reason, string? code, int? sent, int? indexed, int? limit, int? cut)
    {
        EventId = eventId;
        Index = index;
        Reason = reason;
        Code = code;
        Sent = sent;
        Indexed = indexed;
        Limit = limit;
        Cut = cut;
    }

    /// <summary>The id sent with the event.</summary>
    public string EventId { get; }

    /// <summary>Zero-based position in the original batch, before any subset retries.</summary>
    public int Index { get; }

    /// <summary>The server's explanation.</summary>
    public string Reason { get; }

    /// <summary>Server code, including future codes, or null for a plain adjustment.</summary>
    public string? Code { get; }

    /// <summary>Number of targets or changes sent.</summary>
    public int? Sent { get; }

    /// <summary>Number of targets or changes indexed for search.</summary>
    public int? Indexed { get; }

    /// <summary>Indexing limit, in items or UTF-16 code units per field name.</summary>
    public int? Limit { get; }

    /// <summary>Number of change field names shortened.</summary>
    public int? Cut { get; }
}

/// <summary>
/// An event needs attention, reported through <see cref="LogbirdOptions.OnError"/> and the logger; nothing was dropped.
/// The SDK's own warning (an identifier a server may index differently from what is sent: surrounding whitespace, longer
/// than the indexed length, a lone surrogate, more than 64 targets) is raised by <c>Track</c> just after it queues the
/// event, so a flush may already be sending it; a server warning (such as an adjusted <c>occurredAt</c>) is raised after
/// the server stored the event.
/// </summary>
public sealed class LogbirdEventWarning : LogbirdDeliveryException
{
    internal LogbirdEventWarning(string eventId, string action, string reason, string message, LogbirdIngestWarning? ingest = null)
        : base(message)
    {
        EventId = eventId;
        Action = action;
        Reason = reason;
        Code = ingest?.Code;
        Sent = ingest?.Sent;
        Indexed = ingest?.Indexed;
        Limit = ingest?.Limit;
        Cut = ingest?.Cut;
    }

    /// <inheritdoc cref="LogbirdIngestWarning.Code"/>
    public string? Code { get; }

    /// <inheritdoc cref="LogbirdIngestWarning.Sent"/>
    public int? Sent { get; }

    /// <inheritdoc cref="LogbirdIngestWarning.Indexed"/>
    public int? Indexed { get; }

    /// <inheritdoc cref="LogbirdIngestWarning.Limit"/>
    public int? Limit { get; }

    /// <inheritdoc cref="LogbirdIngestWarning.Cut"/>
    public int? Cut { get; }

    /// <summary>The event id. Not part of <see cref="Exception.Message"/>, which never contains event data.</summary>
    public string EventId { get; }

    /// <summary>The event action.</summary>
    public string Action { get; }

    /// <summary>
    /// What to look at: for example the SDK's <c>surrounding whitespace in actor.id: sent exactly as given; …</c>, or the
    /// server's reason for an adjusted <c>occurredAt</c>.
    /// </summary>
    public string Reason { get; }
}

/// <summary>The server stored a batch but rejected some of its events. Each rejected event is also passed to <see cref="LogbirdOptions.OnDrop"/>.</summary>
public sealed class LogbirdRejectedException : LogbirdDeliveryException
{
    internal LogbirdRejectedException(int count, IReadOnlyList<string> codes)
        : base($"{count} event(s) rejected by Logbird: {string.Join(", ", codes.Distinct())}.")
    {
        Count = count;
        Codes = Internal.ReadOnly.List(codes);
    }

    /// <summary>How many events were rejected.</summary>
    public int Count { get; }

    /// <summary>
    /// The rejection code of each event, for example <c>invalid_event</c> or <c>duplicate_id_conflict</c>. Read-only: a
    /// copy, which a cast cannot change.
    /// </summary>
    public IReadOnlyList<string> Codes { get; }
}
