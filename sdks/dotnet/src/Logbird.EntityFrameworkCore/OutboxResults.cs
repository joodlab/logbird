using System;
using System.Collections.Generic;
using System.Linq;
using Logbird.Delivery;

namespace Logbird.EntityFrameworkCore;

/// <summary>Why a drain ended.</summary>
public enum DrainStop
{
    /// <summary>No event was due any more.</summary>
    Empty = 0,

    /// <summary>A request settled nothing, so the rest of the backlog was left for a later drain.</summary>
    Failure = 1,

    /// <summary>The caller asked it to stop.</summary>
    Canceled = 2,
}

/// <summary>What one <see cref="AuditOutbox{TContext}.DrainAsync"/> did.</summary>
public sealed class DrainSummary
{
    internal DrainSummary()
    {
    }

    /// <summary>Requests made.</summary>
    public int Requests { get; private set; }

    /// <summary>Events Logbird confirmed.</summary>
    public int Delivered { get; private set; }

    /// <summary>Events Logbird refused.</summary>
    public int Rejected { get; private set; }

    /// <summary>Answers that left an event pending. An event tried twice counts twice.</summary>
    public int Unsettled { get; private set; }

    /// <summary>Why the drain ended.</summary>
    public DrainStop Stopped { get; internal set; }

    /// <summary>The last delivery failure, or null.</summary>
    public DeliveryFailure? Failure { get; private set; }

    internal void Count(DeliveryAttempt attempt)
    {
        Requests++;
        Delivered += attempt.Outcomes.Count(outcome => outcome.State == DeliveryState.Delivered);
        Rejected += attempt.Outcomes.Count(outcome => outcome.State == DeliveryState.Rejected);
        Unsettled += attempt.Outcomes.Count(outcome => outcome.State == DeliveryState.Unsettled);
        Failure = attempt.Failure ?? Failure;
    }
}

/// <summary>What <see cref="AuditOutbox{TContext}.ReconcileAsync"/> found.</summary>
public sealed class ReconcileReport
{
    internal readonly List<string> MissingIds = [];
    internal readonly List<string> ExpiredIds = [];
    internal readonly List<string> DifferentIds = [];
    internal readonly List<string> UnverifiableIds = [];

    internal ReconcileReport()
    {
    }

    /// <summary>Delivered events compared.</summary>
    public int Checked { get; internal init; }

    /// <summary>Stored in Logbird with the same content.</summary>
    public int Matched { get; internal set; }

    /// <summary>Have a receipt, but Logbird returned nothing for the id.</summary>
    public IReadOnlyList<string> Missing => MissingIds;

    /// <summary>Not found and older than the project's retention period, so probably deleted by it.</summary>
    public IReadOnlyList<string> Expired => ExpiredIds;

    /// <summary>Logbird holds other content under the id.</summary>
    public IReadOnlyList<string> Different => DifferentIds;

    /// <summary>Found, but this key may not read the original document.</summary>
    public IReadOnlyList<string> Unverifiable => UnverifiableIds;

    /// <summary>Pass as <c>after</c> to continue, or null when every delivered event was compared.</summary>
    public long? Next { get; internal init; }
}

/// <summary>What an <see cref="OutboxException"/> is about.</summary>
public enum OutboxErrorCode
{
    /// <summary>The context has no open transaction, so the event could outlive a change that rolls back.</summary>
    TransactionRequired = 0,

    /// <summary>The event id is already used with other content.</summary>
    IdConflict = 1,

    /// <summary>Only a rejected event that nobody corrected or dismissed can be corrected.</summary>
    NotCorrectable = 2,

    /// <summary>The options have no endpoint and ingest key.</summary>
    DeliveryNotConfigured = 3,
}

/// <summary>An outbox operation was refused. The message never contains event data.</summary>
public sealed class OutboxException : InvalidOperationException
{
    internal OutboxException(OutboxErrorCode code, string message)
        : base(message) => Code = code;

    /// <summary>What went wrong.</summary>
    public OutboxErrorCode Code { get; }
}
