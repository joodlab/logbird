using System.Text.Json.Nodes;
using Logbird.Internal;

namespace Logbird;

/// <summary>
/// One field's value before and after a change. Values are JSON: strings, numbers and booleans convert implicitly,
/// so <c>new AuditChange("status", "draft", "sent")</c> and <c>new AuditChange("limit", 24, 48)</c> both work.
/// Only record values you are allowed to store; redaction replaces values of sensitive fields.
/// </summary>
public sealed class AuditChange
{
    /// <summary>Records that <paramref name="field"/> changed from <paramref name="before"/> to <paramref name="after"/>. A <see langword="null"/> value is stored as JSON null.</summary>
    /// <param name="field">The field name, for example <c>status</c>.</param>
    /// <param name="before">The previous value.</param>
    /// <param name="after">The new value.</param>
    public AuditChange(string field, JsonNode? before, JsonNode? after)
        : this(field, before, hasBefore: true, after, hasAfter: true)
    {
    }

    private AuditChange(string field, JsonNode? before, bool hasBefore, JsonNode? after, bool hasAfter)
    {
        Field = Guard.NotNull(field, nameof(field));
        Before = before;
        HasBefore = hasBefore;
        After = after;
        HasAfter = hasAfter;
    }

    /// <summary>The field name.</summary>
    public string Field { get; }

    /// <summary>The previous value. Check <see cref="HasBefore"/> to tell "no previous value" from JSON null.</summary>
    public JsonNode? Before { get; }

    /// <summary>The new value. Check <see cref="HasAfter"/> to tell "no new value" from JSON null.</summary>
    public JsonNode? After { get; }

    /// <summary>Whether a previous value is recorded. <see langword="false"/> for a field that was just set.</summary>
    public bool HasBefore { get; }

    /// <summary>Whether a new value is recorded. <see langword="false"/> for a field that was removed.</summary>
    public bool HasAfter { get; }

    /// <summary>The record this change belongs to, or <see langword="null"/> when not stated. Set it with <see cref="AttributedTo"/>.</summary>
    public ChangeRecord? Record { get; private init; }

    /// <summary>What is known about the write behind this change, or <see langword="null"/> when nothing was checked.</summary>
    public ChangeCommit? Commit { get; private init; }

    /// <summary>Whether the comparison that returned this change was cut. Kept on each change so a combined list still warns.</summary>
    internal bool FromCutComparison { get; set; }

    /// <summary>
    /// A copy that states which record the change belongs to, for an event that changes several, and optionally what is
    /// known about the write behind it. List the record in <see cref="AuditEvent.Targets"/> too.
    /// </summary>
    /// <param name="record">The record, or <see langword="null"/> when the source does not know it.</param>
    /// <param name="commit">What the source knows about the commit. Leave it out when nothing was checked: the event's outcome does not imply it.</param>
    public AuditChange AttributedTo(ChangeRecord? record, ChangeCommit? commit = null)
        => new(Field, Before, HasBefore, After, HasAfter) { Record = record, Commit = commit, FromCutComparison = FromCutComparison };

    internal AuditChange DeepClone()
        => new(Field, Internal.JsonTree.Clone(Before), HasBefore, Internal.JsonTree.Clone(After), HasAfter)
        {
            Record = Record,
            Commit = Commit,
            FromCutComparison = FromCutComparison,
        };

    /// <summary>Records a field that was set for the first time, for example on a created record.</summary>
    /// <param name="field">The field name.</param>
    /// <param name="after">The new value.</param>
    public static AuditChange Set(string field, JsonNode? after) => new(field, null, hasBefore: false, after, hasAfter: true);

    /// <summary>Records a field that was removed, for example on a deleted record.</summary>
    /// <param name="field">The field name.</param>
    /// <param name="before">The previous value.</param>
    public static AuditChange Removed(string field, JsonNode? before) => new(field, before, hasBefore: true, null, hasAfter: false);

    /// <summary>Records that a secret changed without storing either value: both sides are <c>[redacted]</c>.</summary>
    /// <param name="field">The field name, for example <c>password</c>.</param>
    public static AuditChange Secret(string field) => new(field, "[redacted]", "[redacted]");
}

/// <summary>The record one change belongs to.</summary>
/// <param name="Type">The record type, for example <c>room</c>.</param>
/// <param name="Id">The record's stable id.</param>
/// <remarks>
/// Its <c>ToString()</c> lists no values, so writing it as text cannot leak them. A structured logger that serializes its
/// properties still sees them.
/// </remarks>
public sealed record ChangeRecord(string Type, string Id)
{
    /// <summary>
    /// <c>ToString()</c> lists no values (not even the type), so writing this object as text cannot leak anything. A structured logger that serializes its properties still sees them.
    /// </summary>
#pragma warning disable CA1822 // The compiler-generated record ToString calls this instance member by name.
    private bool PrintMembers(System.Text.StringBuilder builder)
    {
        _ = builder;
        return false;
    }
#pragma warning restore CA1822

    /// <summary>The record's version once the change applied, as your source reports it.</summary>
    public string? Version { get; init; }
}

/// <summary>What a source knows about the write behind one change. Logbird stores it and does not verify it.</summary>
/// <param name="State">One of <see cref="ChangeCommitState"/>. The server leaves out any other value.</param>
/// <remarks>
/// Its <c>ToString()</c> lists no values, so writing it as text cannot leak them. A structured logger that serializes its
/// properties still sees them.
/// </remarks>
public sealed record ChangeCommit(string State)
{
    /// <summary>
    /// <c>ToString()</c> lists no values (not even the state), so writing this object as text cannot leak anything. A structured logger that serializes its properties still sees them.
    /// </summary>
#pragma warning disable CA1822 // The compiler-generated record ToString calls this instance member by name.
    private bool PrintMembers(System.Text.StringBuilder builder)
    {
        _ = builder;
        return false;
    }
#pragma warning restore CA1822

    /// <summary>What your source can look the commit up by, such as a transaction id.</summary>
    public string? Id { get; init; }
}

/// <summary>The values of <see cref="ChangeCommit.State"/>.</summary>
public static class ChangeCommitState
{
    /// <summary>The source confirmed that the change was committed.</summary>
    public const string Committed = "committed";

    /// <summary>The source confirmed that the change was undone.</summary>
    public const string RolledBack = "rolled_back";

    /// <summary>The source could not tell, for example after a lost connection during commit.</summary>
    public const string Unknown = "unknown";
}
