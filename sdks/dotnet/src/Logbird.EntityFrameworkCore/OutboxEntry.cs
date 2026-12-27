using System;
using System.Text.RegularExpressions;
using Logbird.Delivery;
using Microsoft.EntityFrameworkCore;

namespace Logbird.EntityFrameworkCore;

/// <summary>Where an outbox event is in its delivery.</summary>
public enum OutboxState
{
    /// <summary>Not confirmed yet. If it was attempted, Logbird may already hold it.</summary>
    Pending = 0,

    /// <summary>Logbird confirmed that it stored the event.</summary>
    Delivered = 1,

    /// <summary>Logbird refused the event. It is not retried on its own.</summary>
    Rejected = 2,
}

/// <summary>
/// One row of the outbox table. Query it with <c>db.Set&lt;OutboxEntry&gt;()</c>, and change it only through
/// <see cref="AuditOutbox{TContext}"/>: deleting a pending row loses its event.
/// </summary>
public sealed class OutboxEntry
{
    private OutboxEntry()
    {
    }

    internal OutboxEntry(PreparedEvent prepared)
    {
        Id = prepared.Id;
        Body = prepared.Json;
    }

    /// <summary>The order in which events were stored.</summary>
    public long Position { get; private set; }

    /// <summary>The event id. It never changes.</summary>
    public string Id { get; private set; } = string.Empty;

    /// <summary>The exact JSON text that is sent. It never changes, and it can be personal data.</summary>
    public string Body { get; private set; } = string.Empty;

    /// <summary>When the event was stored, by the database clock.</summary>
    public DateTimeOffset CreatedAt { get; private set; }

    /// <summary>The delivery state.</summary>
    public OutboxState State { get; private set; }

    /// <summary>When a pending event is next due or, while <see cref="LeaseToken"/> is set, when that lease expires.</summary>
    public DateTimeOffset AvailableAt { get; private set; }

    /// <summary>Set while a drain is sending the event.</summary>
    public string? LeaseToken { get; private set; }

    /// <summary>How many requests carried the event.</summary>
    public int Attempts { get; private set; }

    /// <summary>When the last request with the event started.</summary>
    public DateTimeOffset? LastAttemptAt { get; private set; }

    /// <summary>Why the last attempt left the event pending: a <see cref="DeliveryFailure"/> code.</summary>
    public string? LastError { get; private set; }

    /// <summary>The HTTP status of that attempt, when the server answered.</summary>
    public int? LastStatus { get; private set; }

    /// <summary>When Logbird confirmed or refused the event.</summary>
    public DateTimeOffset? SettledAt { get; private set; }

    /// <summary>Warning codes from the receipt of a delivered event, comma separated.</summary>
    public string? Warnings { get; private set; }

    /// <summary>Why Logbird refused the event.</summary>
    public string? RejectCode { get; private set; }

    /// <summary>When someone corrected or dismissed a rejected event.</summary>
    public DateTimeOffset? ResolvedAt { get; private set; }

    /// <summary>The id of the event that replaced this rejected one.</summary>
    public string? CorrectedBy { get; private set; }

    /// <summary>Why this rejected event was dismissed.</summary>
    public string? DismissReason { get; private set; }
}

/// <summary>Adds the outbox table to an EF Core model.</summary>
public static partial class OutboxModelBuilderExtensions
{
    /// <summary>
    /// Maps the outbox table. Call it in <c>OnModelCreating</c>, then create a migration as for any other table. The columns
    /// are those of the TypeScript <c>@logbird/outbox</c>.
    /// </summary>
    /// <param name="modelBuilder">The model builder.</param>
    /// <param name="table">The table name: lowercase, at most 41 characters, because the index names are built from it.</param>
    /// <param name="schema">The schema. Defaults to the model's default schema.</param>
    public static ModelBuilder AddLogbirdOutbox(this ModelBuilder modelBuilder, string table = "logbird_outbox", string? schema = null)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        ArgumentNullException.ThrowIfNull(table);
        if (!TableName().IsMatch(table))
        {
            throw new ArgumentException("The outbox table needs a lowercase name of letters, digits and underscores, at most 41 characters.", nameof(table));
        }

        return modelBuilder.Entity<OutboxEntry>(entry =>
        {
            entry.ToTable(table, schema, builder => builder.HasCheckConstraint(table + "_state_check", "state IN ('pending', 'delivered', 'rejected')"));
            entry.HasKey(e => e.Position).HasName(table + "_pkey");

            // An alternate key: a unique constraint that EF Core also refuses to update.
            entry.HasAlternateKey(e => e.Id).HasName(table + "_id_key");
            entry.Property(e => e.Position).HasColumnName("seq").HasColumnType("bigint").ValueGeneratedOnAdd();
            entry.Property(e => e.Id).HasColumnName("id").HasColumnType("text");
            entry.Property(e => e.Body).HasColumnName("body").HasColumnType("text");
            entry.Property(e => e.CreatedAt).HasColumnName("created_at").HasColumnType("timestamp with time zone").HasDefaultValueSql("clock_timestamp()");
            entry.Property(e => e.State).HasColumnName("state").HasColumnType("text").HasDefaultValue(OutboxState.Pending)
                .HasConversion(
                    state => state == OutboxState.Delivered ? "delivered" : state == OutboxState.Rejected ? "rejected" : "pending",
                    text => text == "delivered" ? OutboxState.Delivered : text == "rejected" ? OutboxState.Rejected : OutboxState.Pending);
            entry.Property(e => e.AvailableAt).HasColumnName("available_at").HasColumnType("timestamp with time zone").HasDefaultValueSql("now()");
            entry.Property(e => e.LeaseToken).HasColumnName("lease_token").HasColumnType("text");
            entry.Property(e => e.Attempts).HasColumnName("attempts").HasColumnType("integer").HasDefaultValue(0);
            entry.Property(e => e.LastAttemptAt).HasColumnName("last_attempt_at").HasColumnType("timestamp with time zone");
            entry.Property(e => e.LastError).HasColumnName("last_error").HasColumnType("text");
            entry.Property(e => e.LastStatus).HasColumnName("last_status").HasColumnType("integer");
            entry.Property(e => e.SettledAt).HasColumnName("settled_at").HasColumnType("timestamp with time zone");
            entry.Property(e => e.Warnings).HasColumnName("warnings").HasColumnType("text");
            entry.Property(e => e.RejectCode).HasColumnName("reject_code").HasColumnType("text");
            entry.Property(e => e.ResolvedAt).HasColumnName("resolved_at").HasColumnType("timestamp with time zone");
            entry.Property(e => e.CorrectedBy).HasColumnName("corrected_by").HasColumnType("text");
            entry.Property(e => e.DismissReason).HasColumnName("dismiss_reason").HasColumnType("text");
            entry.HasIndex(e => new { e.AvailableAt, e.Position }, table + "_pending_idx").HasFilter("state = 'pending'");
            entry.HasIndex(e => new { e.SettledAt, e.Position }, table + "_delivered_idx").HasFilter("state = 'delivered'");
            entry.HasIndex(e => e.Position, table + "_rejected_idx").HasFilter("state = 'rejected'");
        });
    }

    [GeneratedRegex("^[a-z_][a-z0-9_]{0,40}\\z")]
    private static partial Regex TableName();
}
