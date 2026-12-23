using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Transactions;
using Logbird.Delivery;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Storage;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

// Statements below insert the table name, which AddLogbirdOutbox validated and the provider quoted. Every value is a parameter.
#pragma warning disable EF1002

namespace Logbird.EntityFrameworkCore;

/// <summary>
/// Stores audit events in the transaction of the change they describe, and delivers them to Logbird from a worker. An
/// event exists if and only if its transaction commits, and is retried with the same id and bytes until Logbird answers
/// for it. Needs PostgreSQL and <see cref="OutboxModelBuilderExtensions.AddLogbirdOutbox"/> in the model. Thread-safe;
/// create one per application.
/// </summary>
/// <typeparam name="TContext">The application's context.</typeparam>
public sealed partial class AuditOutbox<TContext> : IDisposable
    where TContext : DbContext
{
    private static readonly TimeSpan MaxBackoff = TimeSpan.FromMinutes(5);

    /// <summary>The envelope around the events of a request.</summary>
    private const int EnvelopeBytes = 13;

    private readonly Func<Session> _open;
    private readonly OutboxOptions _options;
    private readonly EventPreparer _preparer;
    private readonly EventSender? _sender;
    private readonly SemaphoreSlim _wake = new(0, 1);

    /// <summary>Creates an outbox without dependency injection.</summary>
    /// <param name="createContext">Creates a context for everything except <see cref="Add"/> and <see cref="EnqueueAsync"/>. The outbox disposes it.</param>
    /// <param name="options">The settings. Do not change them afterwards.</param>
    /// <param name="logger">Receives event warnings when <see cref="OutboxOptions.OnWarning"/> is not set.</param>
    /// <exception cref="ArgumentException">A setting is invalid.</exception>
    public AuditOutbox(Func<TContext> createContext, OutboxOptions options, ILogger? logger = null)
        : this(FromFactory(createContext), options, logger)
    {
    }

    internal AuditOutbox(Func<Session> open, OutboxOptions options, ILogger? logger)
    {
        ArgumentNullException.ThrowIfNull(options);
        options.Validate();
        _open = open;
        _options = options;
        var log = logger ?? NullLogger.Instance;
        _preparer = new EventPreparer(options.Redaction, options.Environment, options.Source, options.OnWarning ?? (warning => LogEventWarning(log, warning.EventId, warning.Message)));
        if (options.Endpoint is not null || options.IngestKey is not null)
        {
            _sender = new EventSender(options.Endpoint!, options.IngestKey!, options.RequestTimeout, options.AllowInsecureHttp, options.HttpClient);
        }
    }

    /// <summary>A context and what owns it.</summary>
    internal sealed record Session(TContext Context, IAsyncDisposable Owner);

    /// <summary>
    /// Adds an event to <paramref name="db"/>, so the next <c>SaveChanges</c> stores it in the same transaction as your
    /// changes. If saving fails or the transaction rolls back, there is no event. Saving fails when the id is already
    /// used; use <see cref="EnqueueAsync"/> to repeat an event safely.
    /// </summary>
    /// <param name="db">The context that saves the business change.</param>
    /// <param name="auditEvent">The event. Its id, time and redacted JSON are fixed by this call.</param>
    /// <returns>The event id.</returns>
    /// <exception cref="ArgumentException">Logbird would refuse the event. See <see cref="EventPreparer.Prepare"/>.</exception>
    public string Add(TContext db, AuditEvent auditEvent)
    {
        _ = Table(db);
        var prepared = _preparer.Prepare(auditEvent);
        db.Add(new OutboxEntry(prepared));
        return prepared.Id;
    }

    /// <summary>
    /// Stores an event now, in the transaction that is open on <paramref name="db"/>. Use it with <c>ExecuteUpdate</c> and
    /// raw SQL, which bypass <c>SaveChanges</c>, or when the same event may be stored twice: the same id with the same
    /// content is stored once. For that, set <see cref="AuditEvent.Id"/> and <see cref="AuditEvent.OccurredAt"/> yourself.
    /// </summary>
    /// <param name="db">The context with the open transaction.</param>
    /// <param name="auditEvent">The event.</param>
    /// <param name="cancellationToken">Cancels the statement.</param>
    /// <returns>The event id.</returns>
    /// <exception cref="OutboxException">There is no open transaction, or the id is already used with other content.</exception>
    /// <exception cref="ArgumentException">Logbird would refuse the event. See <see cref="EventPreparer.Prepare"/>.</exception>
    public Task<string> EnqueueAsync(TContext db, AuditEvent auditEvent, CancellationToken cancellationToken = default)
    {
        var table = Table(db);
        if (db.Database.CurrentTransaction is null && db.Database.GetEnlistedTransaction() is null && Transaction.Current is null)
        {
            throw new OutboxException(OutboxErrorCode.TransactionRequired, "EnqueueAsync needs an open transaction on the context. Use Add with SaveChanges, or EnqueueStandaloneAsync for an event with no business write.");
        }

        return InsertAsync(db, table, auditEvent, cancellationToken);
    }

    /// <summary>
    /// Stores an event on its own, for something with no business write, such as a denied request. It is stored even if a
    /// surrounding <see cref="TransactionScope"/> rolls back.
    /// </summary>
    /// <param name="auditEvent">The event.</param>
    /// <param name="cancellationToken">Cancels the statement.</param>
    /// <returns>The event id.</returns>
    /// <exception cref="OutboxException">The id is already used with other content.</exception>
    /// <exception cref="ArgumentException">Logbird would refuse the event. See <see cref="EventPreparer.Prepare"/>.</exception>
    public Task<string> EnqueueStandaloneAsync(AuditEvent auditEvent, CancellationToken cancellationToken = default)
        => RunAsync((db, table) => InsertAsync(db, table, auditEvent, cancellationToken));

    /// <summary>Makes the hosted worker look for events now instead of at its next poll. Call it after a commit. Optional.</summary>
    public void Wake()
    {
        try
        {
            _wake.Release();
        }
        catch (SemaphoreFullException)
        {
            // It is already going to look.
        }
    }

    internal Task WaitForWorkAsync(CancellationToken stop) => _wake.WaitAsync(_options.PollInterval, stop);

    /// <summary>
    /// Sends due events until none is left, a request settles nothing, or <paramref name="stop"/> is cancelled. Any number of
    /// drains, in any number of processes, can run at once.
    /// </summary>
    /// <param name="stop">
    /// Stops before the next request. A request in progress finishes, within <see cref="OutboxOptions.RequestTimeout"/>, so
    /// its receipts are kept.
    /// </param>
    /// <exception cref="OutboxException">The options have no endpoint and ingest key.</exception>
    public async Task<DrainSummary> DrainAsync(CancellationToken stop = default)
    {
        var sender = _sender ?? throw new OutboxException(OutboxErrorCode.DeliveryNotConfigured, "Set OutboxOptions.Endpoint and IngestKey to deliver events.");
        var summary = new DrainSummary();
        var limit = _options.BatchSize;
        while (!stop.IsCancellationRequested)
        {
            var token = Guid.NewGuid().ToString("N");
            var claimed = await ClaimAsync(token, limit).ConfigureAwait(false);
            if (claimed.Count == 0)
            {
                return summary;
            }

            var attempt = await sender.SendAsync(claimed.ConvertAll(entry => new PreparedEvent(entry.Id, entry.Body)), CancellationToken.None).ConfigureAwait(false);

            // A proxy can allow less than Logbird does. Find a size it accepts instead of repeating the refused one.
            var tooLarge = attempt.Failure?.StatusCode == HttpStatusCode.RequestEntityTooLarge && claimed.Count > 1;
            await SettleAsync(token, claimed, attempt, tooLarge).ConfigureAwait(false);
            summary.Count(attempt);
            if (tooLarge)
            {
                limit = (claimed.Count + 1) / 2;
            }
            else if (attempt.Outcomes.All(outcome => outcome.State == DeliveryState.Unsettled))
            {
                summary.Stopped = DrainStop.Failure;
                return summary;
            }
        }

        summary.Stopped = DrainStop.Canceled;
        return summary;
    }

    /// <summary>
    /// Reads the state of the backlog. An exception means that the state is unknown, never that it is healthy.
    /// </summary>
    /// <param name="cancellationToken">Cancels the query.</param>
    public Task<CaptureHealth> GetHealthAsync(CancellationToken cancellationToken = default) => RunAsync(async (db, table) =>
    {
        var facts = await db.Database.SqlQueryRaw<string>(
            $"""
            WITH pending AS MATERIALIZED (
              SELECT created_at, available_at, lease_token, attempts, last_attempt_at, last_error, last_status FROM {table} WHERE state = 'pending'
            ), rejected AS MATERIALIZED (
              SELECT settled_at, reject_code FROM {table} WHERE state = 'rejected' AND resolved_at IS NULL
            ), facts AS (
              SELECT now() AS now, NOT EXISTS (SELECT FROM {table}) AS empty,
                count(*) AS pending,
                count(*) FILTER (WHERE attempts = 0) AS never_attempted,
                count(*) FILTER (WHERE lease_token IS NOT NULL AND available_at > now()) AS in_flight,
                count(*) FILTER (WHERE lease_token IS NOT NULL AND available_at <= now()) AS interrupted,
                count(*) FILTER (WHERE lease_token IS NULL AND last_error = '{DeliveryFailure.Pending}') AS awaiting_receipt,
                min(created_at) AS oldest_at,
                min(available_at) FILTER (WHERE available_at <= now()) AS ready_since,
                max(last_attempt_at) AS last_attempt_at,
                (SELECT coalesce(json_agg(f ORDER BY f.count DESC, f.code), '[]') FROM (
                  SELECT last_error AS code, last_status AS status, count(*) AS count FROM pending WHERE last_error IS NOT NULL GROUP BY 1, 2
                ) f) AS failures,
                (SELECT count(*) FROM rejected) AS rejected,
                (SELECT min(settled_at) FROM rejected) AS oldest_rejected_at,
                (SELECT coalesce(json_agg(c ORDER BY c.count DESC, c.code), '[]') FROM (
                  SELECT reject_code AS code, count(*) AS count FROM rejected GROUP BY 1
                ) c) AS codes,
                (SELECT settled_at FROM {table} WHERE state = 'delivered' ORDER BY settled_at DESC LIMIT 1) AS last_delivered_at
              FROM pending
            )
            SELECT row_to_json(facts)::text AS "Value" FROM facts
            """).ToListAsync(cancellationToken).ConfigureAwait(false);
        return CaptureHealth.Judge(HealthFacts.Parse(facts[0]), _options.Name ?? Mapping(db).GetTableName()!, _options.WarnAfter, _options.EffectiveCriticalAfter);
    });

    /// <summary>
    /// Sends settled events again with their original id and bytes, for example after the cause of a rejection was fixed on
    /// the server. Logbird does not duplicate an event it already holds. Pending and corrected events are skipped.
    /// </summary>
    /// <param name="ids">The event ids.</param>
    /// <param name="cancellationToken">Cancels the statement.</param>
    /// <returns>The ids that will be sent again.</returns>
    public Task<IReadOnlyList<string>> RequeueAsync(IEnumerable<string> ids, CancellationToken cancellationToken = default)
        => ChangeSettledAsync(
            "state = 'pending', available_at = now(), settled_at = NULL, warnings = NULL, reject_code = NULL, resolved_at = NULL, dismiss_reason = NULL",
            "state <> 'pending' AND corrected_by IS NULL",
            [ids.ToArray()],
            cancellationToken);

    /// <summary>
    /// Replaces a rejected event with a corrected one under a new id. The original row and bytes stay, marked with the new id.
    /// </summary>
    /// <param name="id">The rejected event.</param>
    /// <param name="corrected">
    /// The correction. When its <see cref="AuditContext.ParentEventId"/> is empty, this call sets it to <paramref name="id"/>.
    /// </param>
    /// <param name="cancellationToken">Cancels the statement.</param>
    /// <returns>The id of the correction.</returns>
    /// <exception cref="OutboxException"><paramref name="id"/> is not an unresolved rejected event, or both ids are the same.</exception>
    public Task<string> CorrectAsync(string id, AuditEvent corrected, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(id);
        ArgumentNullException.ThrowIfNull(corrected);
        corrected.Context.ParentEventId ??= id;
        var prepared = _preparer.Prepare(corrected);
        if (prepared.Id == id)
        {
            throw new OutboxException(OutboxErrorCode.IdConflict, "A correction needs a new event id.");
        }

        return RunAsync(async (db, table) =>
        {
            // One statement, so the original is marked if and only if the correction is stored.
            var stored = await db.Database.ExecuteSqlRawAsync(
                $$"""
                WITH original AS (
                  UPDATE {{table}} SET resolved_at = now(), corrected_by = {1}
                  WHERE id = {0} AND state = 'rejected' AND resolved_at IS NULL RETURNING id
                )
                INSERT INTO {{table}} (id, body) SELECT {1}, {2} FROM original
                """,
                [id, prepared.Id, prepared.Json],
                cancellationToken).ConfigureAwait(false);

            // A retrying execution strategy can repeat a statement that did commit.
            if (stored == 0 && !await db.Set<OutboxEntry>().AnyAsync(entry => entry.Id == id && entry.CorrectedBy == prepared.Id, cancellationToken).ConfigureAwait(false))
            {
                throw new OutboxException(OutboxErrorCode.NotCorrectable, "The event is not an unresolved rejected event.");
            }

            return prepared.Id;
        });
    }

    /// <summary>Records that rejected events will not reach Logbird, which stops the alarm. The rows stay.</summary>
    /// <param name="ids">The event ids.</param>
    /// <param name="reason">Why.</param>
    /// <param name="cancellationToken">Cancels the statement.</param>
    /// <returns>The ids that were dismissed: those of unresolved rejected events.</returns>
    public Task<IReadOnlyList<string>> DismissAsync(IEnumerable<string> ids, string reason, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(reason);
        return ChangeSettledAsync("resolved_at = now(), dismiss_reason = {1}", "state = 'rejected' AND resolved_at IS NULL", [ids.ToArray(), reason], cancellationToken);
    }

    /// <summary>Deletes old receipts. Never deletes a pending or rejected event. A deleted receipt can no longer be reconciled.</summary>
    /// <param name="deliveredBefore">Deletes receipts settled before this time.</param>
    /// <param name="limit">The most rows to delete, 1 to 100,000. Call again until it returns less.</param>
    /// <param name="cancellationToken">Cancels the statement.</param>
    /// <returns>How many rows were deleted.</returns>
    public Task<int> PruneAsync(DateTimeOffset deliveredBefore, int limit = 10_000, CancellationToken cancellationToken = default)
    {
        InRange(limit, 100_000);
        return RunAsync((db, table) => db.Database.ExecuteSqlRawAsync(
            $$"""
            DELETE FROM {{table}} WHERE state = 'delivered' AND seq IN (
              SELECT seq FROM {{table}} WHERE state = 'delivered' AND settled_at < {0} ORDER BY settled_at, seq LIMIT {1}
            )
            """,
            [deliveredBefore.ToUniversalTime(), limit],
            cancellationToken));
    }

    /// <summary>
    /// Reads delivered events back from Logbird and compares their content. Makes one request per event and changes nothing.
    /// </summary>
    /// <param name="reader">A client with a project-wide read key.</param>
    /// <param name="after"><see cref="ReconcileReport.Next"/> of the previous report.</param>
    /// <param name="limit">Events to check, 1 to 1000.</param>
    /// <param name="cancellationToken">Cancels the reads.</param>
    /// <exception cref="LogbirdApiException">Logbird could not be read. Nothing is known about the events.</exception>
    public async Task<ReconcileReport> ReconcileAsync(LogbirdReadClient reader, long after = 0, int limit = 100, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(reader);
        InRange(limit, 1000);
        var entries = await RunAsync((db, _) => db.Set<OutboxEntry>().AsNoTracking()
            .Where(entry => entry.State == OutboxState.Delivered && entry.Position > after)
            .OrderBy(entry => entry.Position).Take(limit).ToListAsync(cancellationToken)).ConfigureAwait(false);
        var report = new ReconcileReport { Checked = entries.Count, Next = entries.Count == limit ? entries[^1].Position : null };
        DateTimeOffset? cutoff = null;
        foreach (var entry in entries)
        {
            var detail = await reader.GetEventAsync(entry.Id, cancellationToken).ConfigureAwait(false);
            if (detail is null)
            {
                cutoff ??= DateTimeOffset.UtcNow.AddDays(-(await reader.GetHistoryHorizonAsync(cancellationToken).ConfigureAwait(false)).RetentionDays);
                using var body = JsonDocument.Parse(entry.Body, new JsonDocumentOptions { MaxDepth = int.MaxValue });
                (body.RootElement.GetProperty("occurredAt").GetDateTimeOffset() < cutoff ? report.ExpiredIds : report.MissingIds).Add(entry.Id);
            }
            else if (detail.Payload.ValueKind == JsonValueKind.Null)
            {
                report.UnverifiableIds.Add(entry.Id);
            }
            else if (new PreparedEvent(entry.Id, entry.Body).HasSameContent(detail.Payload))
            {
                report.Matched++;
            }
            else
            {
                report.DifferentIds.Add(entry.Id);
            }
        }

        return report;
    }

    /// <summary>Closes the HTTP client this outbox owns.</summary>
    public void Dispose()
    {
        _sender?.Dispose();
        _wake.Dispose();
    }

    private async Task<string> InsertAsync(TContext db, string table, AuditEvent auditEvent, CancellationToken cancellationToken)
    {
        var prepared = _preparer.Prepare(auditEvent);
        var stored = await db.Database.ExecuteSqlRawAsync(
            $$"""INSERT INTO {{table}} (id, body) VALUES ({0}, {1}) ON CONFLICT (id) DO NOTHING""",
            [prepared.Id, prepared.Json],
            cancellationToken).ConfigureAwait(false);

        // The same event again is a no-op. Anything else must not be lost silently.
        if (stored == 0 && !await db.Set<OutboxEntry>().AnyAsync(entry => entry.Id == prepared.Id && entry.Body == prepared.Json, cancellationToken).ConfigureAwait(false))
        {
            throw new OutboxException(OutboxErrorCode.IdConflict, "The event id is already used with different content.");
        }

        return prepared.Id;
    }

    /// <summary>
    /// Leases the due events that fit one request. SKIP LOCKED keeps concurrent drains apart. An event that was part of
    /// three requests, the last one refused with a status its own content can cause, takes a whole request: otherwise one
    /// such event would hold back every event sent with it.
    /// </summary>
    private Task<List<OutboxEntry>> ClaimAsync(string token, int limit) => RunAsync(async (db, table) =>
    {
        var claimed = await db.Set<OutboxEntry>().FromSqlRaw(
            $$"""
            WITH due AS (
              SELECT seq, available_at,
                CASE WHEN attempts >= 3 AND last_status IN (400, 403, 422, 500) THEN {3} ELSE octet_length(body) + 1 END AS bytes
              FROM {{table}} WHERE state = 'pending' AND available_at <= now() ORDER BY available_at, seq LIMIT {0} FOR UPDATE SKIP LOCKED
            ), sized AS (
              SELECT seq, sum(bytes) OVER (ORDER BY available_at, seq) AS total FROM due
            )
            UPDATE {{table}} o SET lease_token = {1}, available_at = now() + {2} * interval '1 millisecond',
              attempts = o.attempts + 1, last_attempt_at = now()
            FROM sized WHERE o.seq = sized.seq AND sized.total <= {3} RETURNING o.*
            """,
            limit,
            token,
            _options.EffectiveLease.TotalMilliseconds,
            EventSender.MaxRequestBytes - EnvelopeBytes).AsNoTracking().ToListAsync().ConfigureAwait(false);
        claimed.Sort((left, right) => left.Position.CompareTo(right.Position));
        return claimed;
    });

    private async Task SettleAsync(string token, List<OutboxEntry> claimed, DeliveryAttempt attempt, bool retryNow)
    {
        var outcomes = attempt.Outcomes;
        object?[] parameters =
        [
            claimed.Select(entry => entry.Position).ToArray(),
            outcomes.Select(outcome => outcome.State switch { DeliveryState.Delivered => "delivered", DeliveryState.Rejected => "rejected", _ => "pending" }).ToArray(),
            outcomes.Select(outcome => outcome.State == DeliveryState.Rejected ? outcome.RejectionCode ?? "unknown" : null).ToArray(),
            outcomes.Select(outcome => outcome.Warnings.Count > 0 ? string.Join(',', outcome.Warnings) : null).ToArray(),
            claimed.Select(entry => retryNow ? 0 : Backoff(entry.Attempts, attempt.RetryAfter).TotalMilliseconds).ToArray(),
            attempt.Failure?.Code,
            (int?)attempt.Failure?.StatusCode,
            token,
        ];

        // A receipt is a fact even when the lease expired first. Any other result counts only while the lease is ours.
        await RunAsync((db, table) => db.Database.ExecuteSqlRawAsync(
            $$"""
            UPDATE {{table}} o SET state = r.state, lease_token = NULL, reject_code = r.reject, warnings = r.warnings,
              last_error = CASE WHEN r.state = 'pending' THEN {5}::text END,
              last_status = CASE WHEN r.state = 'pending' THEN {6}::int END,
              settled_at = CASE WHEN r.state <> 'pending' THEN now() END,
              available_at = CASE WHEN r.state = 'pending' THEN now() + r.delay * interval '1 millisecond' ELSE now() END
            FROM unnest({0}::bigint[], {1}::text[], {2}::text[], {3}::text[], {4}::float8[]) AS r(seq, state, reject, warnings, delay)
            WHERE o.seq = r.seq AND ((o.state = 'pending' AND o.lease_token = {7}) OR (r.state = 'delivered' AND o.state <> 'delivered'))
            """,
            parameters!)).ConfigureAwait(false);
    }

    /// <summary>Exponential from one second, at most five minutes, with jitter. A server's Retry-After replaces the exponent.</summary>
    private static TimeSpan Backoff(int attempts, TimeSpan? retryAfter)
    {
        var wait = retryAfter ?? TimeSpan.FromSeconds(Math.Pow(2, Math.Min(attempts - 1, 20)));

        // Jitter only spreads load; nothing depends on it being unpredictable.
#pragma warning disable CA5394
        return (wait < MaxBackoff ? wait : MaxBackoff) * (1 + (Random.Shared.NextDouble() / 4));
#pragma warning restore CA5394
    }

    private Task<IReadOnlyList<string>> ChangeSettledAsync(string set, string where, object[] parameters, CancellationToken cancellationToken)
        => RunAsync<IReadOnlyList<string>>(async (db, table) =>
        {
            var changed = await db.Set<OutboxEntry>().FromSqlRaw($"UPDATE {table} SET {set} WHERE id = ANY ({{0}}) AND {where} RETURNING *", parameters)
                .AsNoTracking().ToListAsync(cancellationToken).ConfigureAwait(false);
            return changed.ConvertAll(entry => entry.Id);
        });

    /// <summary>
    /// Runs one statement on a context of its own. An ambient transaction of the caller is left out: a lease or a receipt
    /// that rolls back with it would be lost.
    /// </summary>
    private async Task<T> RunAsync<T>(Func<TContext, string, Task<T>> statement)
    {
        using var independent = new TransactionScope(TransactionScopeOption.Suppress, TransactionScopeAsyncFlowOption.Enabled);
        var (db, owner) = _open();
        await using (owner.ConfigureAwait(false))
        {
            return await statement(db, Table(db)).ConfigureAwait(false);
        }
    }

    /// <summary>The quoted table name, from the model.</summary>
    private static string Table(TContext db)
    {
        ArgumentNullException.ThrowIfNull(db);
        var mapping = Mapping(db);
        if (db.Database.ProviderName != "Npgsql.EntityFrameworkCore.PostgreSQL")
        {
            throw new NotSupportedException("The Logbird outbox needs PostgreSQL, with Npgsql.EntityFrameworkCore.PostgreSQL.");
        }

        return db.GetService<ISqlGenerationHelper>().DelimitIdentifier(mapping.GetTableName()!, mapping.GetSchema());
    }

    private static Microsoft.EntityFrameworkCore.Metadata.IEntityType Mapping(TContext db)
        => db.Model.FindEntityType(typeof(OutboxEntry))
            ?? throw new InvalidOperationException($"{typeof(TContext).Name} has no outbox table. Call modelBuilder.AddLogbirdOutbox() in OnModelCreating and add a migration.");

    private static Func<Session> FromFactory(Func<TContext> createContext)
    {
        ArgumentNullException.ThrowIfNull(createContext);
        return () =>
        {
            var context = createContext();
            return new Session(context, context);
        };
    }

    private static void InRange(int limit, int max)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(limit, 1);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(limit, max);
    }

    [LoggerMessage(EventId = 1, Level = LogLevel.Warning, Message = "Audit event {EventId}: {Warning}")]
    private static partial void LogEventWarning(ILogger logger, string eventId, string warning);
}
