using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Transactions;
using Logbird.Delivery;
using Logbird.Tests;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Logbird.EntityFrameworkCore.Tests;

/// <summary>The outbox against a real PostgreSQL. The ingest side is scripted, except in the crash tests.</summary>
public sealed class AuditOutboxTests(WarehouseDatabase database) : IClassFixture<WarehouseDatabase>, IAsyncLifetime
{
    private readonly FakeServer _server = new();

    public async Task InitializeAsync()
    {
        if (WarehouseDatabase.ConnectionString is not null)
        {
            await database.Sql($"TRUNCATE $outbox, {database.Schema.Name}.stock");
        }
    }

    public Task DisposeAsync()
    {
        _server.Dispose();
        return Task.CompletedTask;
    }

    private AuditOutbox<WarehouseContext> Outbox(Action<OutboxOptions>? configure = null)
    {
        var options = new OutboxOptions
        {
            Endpoint = new Uri("https://audit.example.com"),
            IngestKey = "lb_ingest_fictional",
            Name = "warehouse",
            HttpClient = new HttpClient(_server),
        };
        configure?.Invoke(options);
        return new AuditOutbox<WarehouseContext>(() => database.Open(), options);
    }

    private static AuditEvent Received(string id) => new("stock.received") { Id = id, Targets = { new AuditTarget("stock_item", id) } };

    /// <summary>Makes waiting events due and leases expired, instead of sleeping.</summary>
    private Task Elapse() => database.Sql("UPDATE $outbox SET available_at = available_at - interval '10 minutes' WHERE state = 'pending'");

    private Task Age(int seconds) => database.Sql(
        $"UPDATE $outbox SET created_at = created_at - interval '{seconds} seconds', available_at = available_at - interval '{seconds} seconds', last_attempt_at = last_attempt_at - interval '{seconds} seconds'");

    private async Task<OutboxEntry> Entry(string id)
    {
        await using var db = database.Open();
        return await db.Outbox.AsNoTracking().SingleAsync(entry => entry.Id == id);
    }

    private async Task<string> States()
    {
        await using var db = database.Open();
        var entries = await db.Outbox.AsNoTracking().OrderBy(entry => entry.Position).ToListAsync();
        return string.Join(' ', entries.Select(entry => $"{entry.Id}:{entry.State}"));
    }

    private async Task<string> Stock()
    {
        await using var db = database.Open();
        return string.Join(' ', await db.Stock.OrderBy(item => item.Id).Select(item => item.Id + ":" + item.Quantity).ToListAsync());
    }

    [PostgresFact]
    public async Task An_event_is_stored_with_the_change_or_not_at_all()
    {
        using var outbox = Outbox();
        await using (var db = database.Open())
        {
            db.Add(new StockItem { Id = "kept" });
            outbox.Add(db, Received("kept"));
            await db.SaveChangesAsync();
        }

        await using (var db = database.Open())
        {
            db.Add(new StockItem { Id = "refused", Quantity = -1 });
            outbox.Add(db, Received("refused"));
            await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
        }

        await using (var db = database.Open())
        {
            await using var transaction = await db.Database.BeginTransactionAsync();
            db.Add(new StockItem { Id = "undone" });
            outbox.Add(db, Received("undone"));
            await db.SaveChangesAsync();
            await transaction.RollbackAsync();
        }

        Assert.Equal("kept:0", await Stock());
        Assert.Equal("kept:Pending", await States());
    }

    [PostgresFact]
    public async Task An_event_can_follow_statements_that_bypass_SaveChanges()
    {
        using var outbox = Outbox();
        await using var db = database.Open();
        db.Add(new StockItem { Id = "atlas", Quantity = 5 });
        await db.SaveChangesAsync();

        foreach (var commit in new[] { false, true })
        {
            await using var transaction = await db.Database.BeginTransactionAsync();
            await db.Stock.Where(item => item.Id == "atlas").ExecuteUpdateAsync(set => set.SetProperty(item => item.Quantity, item => item.Quantity + 2));
            await outbox.EnqueueAsync(db, Received(commit ? "second" : "first"));
            if (commit)
            {
                await transaction.CommitAsync();
            }
        }

        Assert.Equal("atlas:7", await Stock());
        Assert.Equal("second:Pending", await States());
    }

    [PostgresFact]
    public async Task Enqueue_needs_a_transaction_unless_it_stands_alone()
    {
        using var outbox = Outbox();
        await using var db = database.Open();
        var refused = await Assert.ThrowsAsync<OutboxException>(() => outbox.EnqueueAsync(db, Received("loose")));
        Assert.Equal(OutboxErrorCode.TransactionRequired, refused.Code);

        using (new TransactionScope(TransactionScopeAsyncFlowOption.Enabled))
        {
            await outbox.EnqueueAsync(db, Received("ambient"));
            await outbox.EnqueueStandaloneAsync(Received("denied"));

            // Not completed: the ambient transaction rolls back.
        }

        Assert.Equal("denied:Pending", await States());
    }

    [PostgresFact]
    public async Task The_same_event_is_stored_once_and_other_content_for_its_id_is_refused()
    {
        using var outbox = Outbox();
        AuditEvent Order(string action) => new(action) { Id = "order-7", OccurredAt = new DateTimeOffset(2026, 12, 1, 10, 0, 0, TimeSpan.Zero) };

        await outbox.EnqueueStandaloneAsync(Order("order.placed"));
        await outbox.EnqueueStandaloneAsync(Order("order.placed"));
        var conflict = await Assert.ThrowsAsync<OutboxException>(() => outbox.EnqueueStandaloneAsync(Order("order.cancelled")));
        Assert.Equal(OutboxErrorCode.IdConflict, conflict.Code);

        await using var db = database.Open();
        db.Add(new StockItem { Id = "atlas" });
        outbox.Add(db, Order("order.placed"));
        await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
        Assert.Equal(string.Empty, await Stock());
        Assert.Contains("order.placed", (await Entry("order-7")).Body, StringComparison.Ordinal);
    }

    [PostgresFact]
    public async Task A_retrying_execution_strategy_stores_one_event()
    {
        using var outbox = Outbox();
        await using var db = database.Open(retry: true);
        var auditEvent = Received("retried");
        auditEvent.OccurredAt = DateTimeOffset.UtcNow;
        var attempts = 0;
        await db.Database.CreateExecutionStrategy().ExecuteAsync(async () =>
        {
            await using var transaction = await db.Database.BeginTransactionAsync();
            await outbox.EnqueueAsync(db, auditEvent);
            if (++attempts == 1)
            {
                throw new TimeoutException("fictional network failure");
            }

            await transaction.CommitAsync();
        });
        Assert.Equal(2, attempts);
        Assert.Equal("retried:Pending", await States());
    }

    [PostgresFact]
    public async Task Each_change_keeps_the_record_the_application_named()
    {
        using var outbox = Outbox();
        await using var db = database.Open();
        db.AddRange(new StockItem { Id = "north", Quantity = 9, Version = 3 }, new StockItem { Id = "south", Quantity = 1, Version = 8 });
        await db.SaveChangesAsync();

        var moved = new AuditEvent("stock.moved") { Id = "move-1" };
        foreach (var (id, difference) in new[] { ("north", -4), ("south", 4) })
        {
            var item = await db.Stock.SingleAsync(candidate => candidate.Id == id);
            item.Quantity += difference;
            item.Version++;
            var entry = db.Entry(item);
            moved.Targets.Add(new AuditTarget("stock_item", id));
            foreach (var change in AuditChanges.Between(entry.OriginalValues, entry.CurrentValues, new ChangesOptions
            {
                Only = ["quantity"],
                Record = new ChangeRecord("stock_item", id) { Version = item.Version.ToString() },
            }))
            {
                moved.Changes.Add(change);
            }
        }

        outbox.Add(db, moved);
        await db.SaveChangesAsync();
        using var body = JsonDocument.Parse((await Entry("move-1")).Body);
        Assert.Equal(
            """[{"field":"quantity","before":9,"after":5,"record":{"type":"stock_item","id":"north","version":"4"}},{"field":"quantity","before":1,"after":5,"record":{"type":"stock_item","id":"south","version":"9"}}]""",
            body.RootElement.GetProperty("changes").GetRawText());
    }

    [PostgresFact]
    public async Task An_event_can_name_the_transaction_that_committed_it()
    {
        using var outbox = Outbox();
        var transactions = new List<string>();
        foreach (var id in new[] { "kept", "undone" })
        {
            await using var db = database.Open();
            await using var transaction = await db.Database.BeginTransactionAsync();
            var transactionId = await db.Database.SqlQuery<string>($"SELECT pg_current_xact_id()::text AS \"Value\"").SingleAsync();
            transactions.Add(transactionId);
            var received = Received(id);
            received.Changes.Add(new AuditChange("quantity", null, 1).AttributedTo(null, new ChangeCommit(ChangeCommitState.Committed) { Id = transactionId }));
            outbox.Add(db, received);
            await db.SaveChangesAsync();
            await (id == "kept" ? transaction.CommitAsync() : transaction.RollbackAsync());
        }

        // The statement exists only where it is true, and PostgreSQL can answer for the id.
        Assert.Equal("kept:Pending", await States());
        Assert.Contains($"\"commit\":{{\"state\":\"committed\",\"id\":\"{transactions[0]}\"}}", (await Entry("kept")).Body, StringComparison.Ordinal);
        await using var check = database.Open();
        Assert.Equal(
            ["committed", "aborted"],
            await check.Database.SqlQuery<string>($"SELECT pg_xact_status(id::xid8) AS \"Value\" FROM unnest({transactions}) WITH ORDINALITY AS t(id, at) ORDER BY at").ToListAsync());
    }

    [PostgresFact]
    public async Task Only_the_unsettled_part_of_a_partial_answer_is_retried_with_the_same_bytes()
    {
        using var outbox = Outbox();
        await outbox.EnqueueStandaloneAsync(Received("a"));
        var text = Received("b");
        text.Metadata["note"] = "غرفة 🛏 \u0000 \ud800";
        await outbox.EnqueueStandaloneAsync(text);
        await outbox.EnqueueStandaloneAsync(Received("c"));
        var stored = (await Entry("b")).Body;
        _server.ThenStatus(HttpStatusCode.ServiceUnavailable, """
            {"error":{"code":"ingest_pending","message":"settling","details":{"accepted":1,"ids":["a"],
            "rejected":[{"index":2,"code":"invalid_event","reason":"invalid_event: fictional"}],"warnings":[{"index":0,"reason":"adjusted"}],"indices":[1],"eventIds":["b"]}}}
            """, retryAfter: "60");

        var partial = await outbox.DrainAsync();
        Assert.Equal((1, 1, 1, 1, DrainStop.Empty, "ingest_pending"), (partial.Requests, partial.Delivered, partial.Rejected, partial.Unsettled, partial.Stopped, partial.Failure!.Code));
        Assert.Equal("a:Delivered b:Pending c:Rejected", await States());
        Assert.Equal("adjusted", (await Entry("a")).Warnings);
        Assert.Equal("invalid_event", (await Entry("c")).RejectCode);
        var waiting = await Entry("b");
        Assert.InRange(waiting.AvailableAt - waiting.LastAttemptAt!.Value, TimeSpan.FromSeconds(55), TimeSpan.FromSeconds(80));
        Assert.Equal((1, 1), ((await outbox.GetHealthAsync()).Pending.Count, (await outbox.GetHealthAsync()).Pending.AwaitingReceipt));

        Assert.Equal(0, (await outbox.DrainAsync()).Requests);
        await Elapse();
        Assert.Equal(1, (await outbox.DrainAsync()).Delivered);
        var requests = _server.Requests.ToArray();
        Assert.Equal(["a,b,c", "b"], requests.Select(request => string.Join(',', request.Ids)));
        Assert.Equal([stored, stored], [requests[0].RawEvents[1], requests[1].RawEvents[0]]);
        Assert.Equal(stored, (await Entry("b")).Body);
    }

    [PostgresFact]
    public async Task A_lost_answer_is_retried_unchanged()
    {
        using var outbox = Outbox();
        await outbox.EnqueueStandaloneAsync(Received("lost"));
        _server.Then(_ => throw new HttpRequestException("fictional reset"));
        var failed = await outbox.DrainAsync();
        Assert.Equal((DrainStop.Failure, "ingest_request_failed", null), (failed.Stopped, failed.Failure!.Code, failed.Failure.StatusCode));
        await Elapse();
        await outbox.DrainAsync();
        Assert.Equal("lost:Delivered", await States());
        var requests = _server.Requests.ToArray();
        Assert.Equal(requests[0].Body, requests[1].Body);
    }

    [PostgresFact]
    public async Task A_receipt_the_database_could_not_store_is_asked_for_again()
    {
        using var outbox = Outbox();
        await outbox.EnqueueStandaloneAsync(Received("unrecorded"));
        _server.ThenAsync(async request =>
        {
            await database.Sql("ALTER TABLE $outbox RENAME TO outbox_away");
            return FakeServer.Accept(request);
        });
        await Assert.ThrowsAnyAsync<Exception>(() => outbox.DrainAsync());
        await database.Sql($"ALTER TABLE {database.Schema.Name}.outbox_away RENAME TO logbird_outbox");

        await Elapse();
        Assert.Equal(1, (await outbox.GetHealthAsync()).Pending.Interrupted);
        await outbox.DrainAsync();
        Assert.Equal("unrecorded:Delivered", await States());
        var requests = _server.Requests.ToArray();
        Assert.Equal(requests[0].Body, requests[1].Body);
    }

    [PostgresFact]
    public async Task Events_of_a_process_killed_while_sending_are_sent_again_unchanged()
    {
        using var outbox = Outbox();
        await outbox.EnqueueStandaloneAsync(Received("crash-1"));
        await outbox.EnqueueStandaloneAsync(Received("crash-2"));
        string sent;
        using (var silent = new SilentServer())
        using (var child = CrashChild.Start("drain", database.Schema.Name, silent.Endpoint))
        {
            sent = await silent.ReceiveAsync();
            child.Kill();
            await child.WaitForExitAsync();
        }

        // The lease still protects the events: the process might only be slow.
        Assert.Equal((2, 0), await Leases());
        Assert.Equal(0, (await outbox.DrainAsync()).Requests);
        await Elapse();
        Assert.Equal((0, 2), await Leases());
        Assert.Equal(2, (await outbox.DrainAsync()).Delivered);
        Assert.Equal(sent, Assert.Single(_server.Requests).Text);

        async Task<(long InFlight, long Interrupted)> Leases()
        {
            var pending = (await outbox.GetHealthAsync()).Pending;
            return (pending.InFlight, pending.Interrupted);
        }
    }

    [PostgresFact]
    public async Task A_process_killed_before_its_commit_leaves_neither_change_nor_event()
    {
        using (var child = CrashChild.Start("save", database.Schema.Name, "https://audit.example.com"))
        {
            Assert.Equal("saved", await child.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(30)));
            child.Kill();
            await child.WaitForExitAsync();
        }

        Assert.Equal((string.Empty, string.Empty), (await Stock(), await States()));
    }

    [PostgresFact]
    public async Task A_late_receipt_counts_after_the_lease_and_a_late_failure_does_not()
    {
        using var outbox = Outbox();
        await outbox.EnqueueStandaloneAsync(Received("slow"));
        foreach (var late in new[] { HttpStatusCode.InternalServerError, HttpStatusCode.Accepted })
        {
            _server.ThenAsync(async request =>
            {
                // Another drain took the event over after this lease expired.
                await database.Sql("UPDATE $outbox SET lease_token = 'other', last_error = 'ingest_timeout'");
                return late == HttpStatusCode.Accepted ? FakeServer.Accept(request) : FakeServer.Json(late, "{}");
            });
            await outbox.DrainAsync();
            var entry = await Entry("slow");
            Assert.Equal(
                late == HttpStatusCode.Accepted ? (OutboxState.Delivered, null, null) : (OutboxState.Pending, "other", "ingest_timeout"),
                (entry.State, entry.LeaseToken, entry.LastError));
            await Elapse();
        }
    }

    [PostgresFact]
    public async Task Concurrent_drains_send_each_event_once()
    {
        using var outbox = Outbox(options => options.BatchSize = 7);
        await using (var db = database.Open())
        {
            for (var index = 0; index < 100; index++)
            {
                outbox.Add(db, Received("e" + index));
            }

            await db.SaveChangesAsync();
        }

        var drains = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => outbox.DrainAsync()));
        Assert.Equal(100, drains.Sum(drain => drain.Delivered));
        var sent = _server.Requests.SelectMany(request => request.Ids).ToList();
        Assert.Equal((100, 100), (sent.Count, sent.Distinct().Count()));
    }

    [PostgresFact]
    public async Task A_refused_key_stops_the_drain_and_stays_critical_until_it_is_fixed()
    {
        using var outbox = Outbox(options => options.BatchSize = 2);
        foreach (var id in new[] { "a", "b", "c", "d" })
        {
            await outbox.EnqueueStandaloneAsync(Received(id));
        }

        _server.ThenStatus(HttpStatusCode.Unauthorized);
        var refused = await outbox.DrainAsync();
        Assert.Equal((1, DrainStop.Failure, HttpStatusCode.Unauthorized), (refused.Requests, refused.Stopped, refused.Failure!.StatusCode));
        var health = await outbox.GetHealthAsync();
        Assert.Equal((CaptureHealthStatus.Critical, 4, 2), (health.Status, health.Pending.Count, health.Pending.NeverAttempted));
        var reason = Assert.Single(health.Reasons);
        Assert.Equal((CaptureHealthReasonCode.DeliveryRefused, 2), (reason.Code, reason.Count));

        await Elapse();
        Assert.Equal(4, (await outbox.DrainAsync()).Delivered);
        health = await outbox.GetHealthAsync();
        Assert.Equal((CaptureHealthStatus.Ok, 0, null), (health.Status, health.Pending.Count, health.Pending.OldestAgeSeconds));
    }

    [PostgresFact]
    public async Task A_proxy_limit_is_met_with_smaller_requests()
    {
        using var outbox = Outbox();
        for (var index = 0; index < 10; index++)
        {
            await outbox.EnqueueStandaloneAsync(Received("p" + index));
        }

        _server.Fallback = request => Task.FromResult(request.Ids.Length > 3 ? FakeServer.Json(HttpStatusCode.RequestEntityTooLarge, "{}") : FakeServer.Accept(request));
        var drain = await outbox.DrainAsync();
        Assert.Equal((10, DrainStop.Empty), (drain.Delivered, drain.Stopped));
    }

    [PostgresFact]
    public async Task An_event_that_fails_every_request_does_not_hold_back_the_others()
    {
        using var outbox = Outbox();
        foreach (var id in new[] { "a", "poison", "b" })
        {
            await outbox.EnqueueStandaloneAsync(Received(id));
        }

        _server.Fallback = request => Task.FromResult(request.Ids.Contains("poison") ? FakeServer.Json(HttpStatusCode.InternalServerError, "{}") : FakeServer.Accept(request));
        for (var round = 0; round < 6; round++)
        {
            await outbox.DrainAsync();
            await Elapse();
        }

        Assert.Equal("a:Delivered poison:Pending b:Delivered", await States());
    }

    [PostgresFact]
    public async Task A_backlog_is_split_at_the_request_size_limit()
    {
        using var outbox = Outbox(options => options.BatchSize = 1000);
        await using (var db = database.Open())
        {
            for (var index = 0; index < 45; index++)
            {
                var large = Received("big" + index);
                large.Metadata["text"] = new string('x', 250_000);
                outbox.Add(db, large);
            }

            await db.SaveChangesAsync();
        }

        var drain = await outbox.DrainAsync();
        Assert.Equal((3, 45), (drain.Requests, drain.Delivered));
        Assert.All(_server.Requests, request => Assert.True(request.Body.Length <= EventSender.MaxRequestBytes));
    }

    [PostgresFact]
    public async Task A_rejected_event_can_be_corrected_requeued_or_dismissed_without_losing_the_original()
    {
        using var outbox = Outbox();
        foreach (var id in new[] { "wrong", "again", "junk" })
        {
            await outbox.EnqueueStandaloneAsync(Received(id));
        }

        _server.Then(request => FakeServer.Accept(request, (0, "duplicate_id_conflict"), (1, "duplicate_id_conflict"), (2, "duplicate_id_conflict")));
        await outbox.DrainAsync();
        var original = await Entry("wrong");
        var health = await outbox.GetHealthAsync();
        Assert.Equal((CaptureHealthStatus.Critical, 3), (health.Status, health.Rejected.Unresolved));
        Assert.Equal(("duplicate_id_conflict", 3), (health.Rejected.Codes[0].Code, health.Rejected.Codes[0].Count));

        var corrected = await outbox.CorrectAsync("wrong", new AuditEvent("stock.received"));
        Assert.Equal(["again"], await outbox.RequeueAsync(["again", "wrong", "unknown"]));
        Assert.Equal(["junk"], await outbox.DismissAsync(["junk", "again"], "test data"));
        var refused = await Assert.ThrowsAsync<OutboxException>(() => outbox.CorrectAsync("wrong", Received("second")));
        Assert.Equal(OutboxErrorCode.NotCorrectable, refused.Code);
        await outbox.DrainAsync();

        Assert.Equal($"wrong:Rejected again:Delivered junk:Rejected {corrected}:Delivered", await States());
        var kept = await Entry("wrong");
        Assert.Equal((original.Body, corrected), (kept.Body, kept.CorrectedBy));
        using var correction = JsonDocument.Parse((await Entry(corrected)).Body);
        Assert.Equal("wrong", correction.RootElement.GetProperty("context").GetProperty("parentEventId").GetString());
        health = await outbox.GetHealthAsync();
        Assert.Equal((CaptureHealthStatus.Ok, 0), (health.Status, health.Rejected.Unresolved));
    }

    [PostgresFact]
    public async Task Health_tells_an_empty_outbox_a_stopped_drain_and_an_outage_apart()
    {
        using var outbox = Outbox();
        Assert.Equal(CaptureHealthStatus.NoData, (await outbox.GetHealthAsync()).Status);
        await outbox.EnqueueStandaloneAsync(Received("old"));
        await Age(600);
        var stalled = await outbox.GetHealthAsync();
        Assert.Equal([CaptureHealthReasonCode.DrainStalled, CaptureHealthReasonCode.BacklogDelayed], stalled.Reasons.Select(reason => reason.Code));
        Assert.True(stalled.Pending.OldestAgeSeconds >= 600);

        _server.ThenStatus(HttpStatusCode.BadGateway);
        await outbox.DrainAsync();
        var outage = await outbox.GetHealthAsync();
        Assert.Equal((CaptureHealthStatus.Warning, CaptureHealthReasonCode.BacklogDelayed), (outage.Status, Assert.Single(outage.Reasons).Code));

        // Unknown is never healthy.
        await database.Sql("ALTER TABLE $outbox RENAME TO outbox_away");
        await Assert.ThrowsAnyAsync<Exception>(() => outbox.GetHealthAsync());
        await database.Sql($"ALTER TABLE {database.Schema.Name}.outbox_away RENAME TO logbird_outbox");
    }

    [PostgresFact]
    public async Task Prune_deletes_only_old_receipts()
    {
        using var outbox = Outbox();
        await outbox.EnqueueStandaloneAsync(Received("refused"));
        _server.Then(request => FakeServer.Accept(request, (0, "invalid_event")));
        await outbox.DrainAsync();
        await outbox.EnqueueStandaloneAsync(Received("sent"));
        await outbox.DrainAsync();
        await outbox.EnqueueStandaloneAsync(Received("waiting"));
        Assert.Equal(0, await outbox.PruneAsync(DateTimeOffset.Now.AddMinutes(-1)));
        Assert.Equal(1, await outbox.PruneAsync(DateTimeOffset.Now.AddMinutes(1)));
        Assert.Equal("refused:Rejected waiting:Pending", await States());
    }

    [PostgresFact]
    public async Task Reconcile_finds_receipts_whose_event_is_gone_or_different()
    {
        using var outbox = Outbox();
        foreach (var id in new[] { "same", "gone", "expired", "changed" })
        {
            var auditEvent = Received(id);
            auditEvent.OccurredAt = id == "expired" ? DateTimeOffset.UtcNow.AddDays(-100) : null;
            await outbox.EnqueueStandaloneAsync(auditEvent);
        }

        await outbox.DrainAsync();
        var stored = (await Entry("same")).Body;
        static string Detail(string payload)
            => $$"""
                {"event":{"id":"e","projectId":"p","timestamp":"2026-12-23T09:00:00.000Z","receivedAt":"2026-12-23T09:00:01.000Z","environment":"","action":"stock.received",
                "category":"","outcome":"success","severity":"info","description":"","actor":null,"impersonator":null,"executor":null,"tenant":null,"source":null,"targets":[],"changes":[],
                "context":{"operationId":"","parentEventId":"","requestId":"","traceId":"","ip":"","userAgent":""},"attributes":{},"conformance":50,"schemaVersion":"","sdk":""},
                "payload":{{payload}},"parents":[],"childCount":0,"operationSize":0}
                """;
        using var handler = new FakeServer
        {
            Fallback = request => Task.FromResult(request.Request.RequestUri!.AbsolutePath switch
            {
                "/v1/events/same" => FakeServer.Json(HttpStatusCode.OK, Detail(stored)),
                "/v1/events/changed" => FakeServer.Json(HttpStatusCode.OK, Detail("""{"id":"changed"}""")),
                "/v1/project" => FakeServer.Json(HttpStatusCode.OK, """{"retentionDays":90,"oldestEventAt":null}"""),
                _ => FakeServer.Json(HttpStatusCode.NotFound, """{"error":{"code":"not_found","message":"fictional"}}"""),
            }),
        };
        using var reader = new LogbirdReadClient(new LogbirdReadOptions { Endpoint = new Uri("https://audit.example.com"), ReadKey = "lb_read_fictional" }, new HttpClient(handler));

        var first = await outbox.ReconcileAsync(reader, limit: 2);
        Assert.Equal((2, 1), (first.Checked, first.Matched));
        Assert.Equal(["gone"], first.Missing);
        var rest = await outbox.ReconcileAsync(reader, first.Next!.Value);
        Assert.Equal(["expired"], rest.Expired);
        Assert.Equal(["changed"], rest.Different);
        Assert.Null(rest.Next);
    }

    [PostgresFact]
    public async Task The_hosted_worker_delivers_after_a_wake_and_finishes_its_request_on_shutdown()
    {
        var builder = Host.CreateApplicationBuilder();
        builder.Services.AddScoped(_ => database.Open());
        builder.Services.AddLogbirdOutbox<WarehouseContext>(options =>
        {
            options.Endpoint = new Uri("https://audit.example.com");
            options.IngestKey = "lb_ingest_fictional";
            options.HttpClient = new HttpClient(_server);
            options.PollInterval = TimeSpan.FromHours(1);
        });
        builder.Services.AddLogbirdOutboxWorker<WarehouseContext>();
        using var host = builder.Build();
        await host.StartAsync();
        var outbox = host.Services.GetRequiredService<AuditOutbox<WarehouseContext>>();

        var started = new TaskCompletionSource();
        var answer = new TaskCompletionSource();
        _server.ThenAsync(async request =>
        {
            started.SetResult();
            await answer.Task;
            return FakeServer.Accept(request);
        });
        await outbox.EnqueueStandaloneAsync(Received("woken"));
        outbox.Wake();
        await started.Task.WaitAsync(TimeSpan.FromSeconds(20));
        var stopping = host.StopAsync();
        answer.SetResult();
        await stopping;
        Assert.Equal("woken:Delivered", await States());
    }

    [PostgresFact]
    public async Task The_hosted_worker_logs_a_lasting_failure_once()
    {
        using var outbox = Outbox(options => options.PollInterval = TimeSpan.FromMilliseconds(100));
        await outbox.EnqueueStandaloneAsync(Received("waiting"));
        _server.Fallback = _ => Task.FromResult(FakeServer.Json(HttpStatusCode.BadGateway, "{}"));
        var log = new ListLogger<OutboxWorker<WarehouseContext>>();
        using var worker = new OutboxWorker<WarehouseContext>(outbox, log);
        await worker.StartAsync(CancellationToken.None);
        for (var wait = 0; _server.Requests.Count < 2 && wait < 100; wait++)
        {
            await Task.Delay(100);
        }

        await worker.StopAsync(CancellationToken.None);
        Assert.Equal(2, _server.Requests.Count);
        Assert.Equal("Audit events are waiting in the outbox: ingest_http_error (HTTP 502). Retrying.", Assert.Single(log.Messages));
    }

    private sealed class ListLogger<T> : ILogger<T>
    {
        public List<string> Messages { get; } = [];

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
            => Messages.Add(formatter(state, exception));
    }

    [PostgresFact]
    public async Task The_migrated_table_is_the_one_the_TypeScript_outbox_uses()
    {
        await using var db = database.Open();
        var columns = await db.Database.SqlQueryRaw<string>(
            """
            SELECT concat_ws(' ', column_name, data_type, CASE is_nullable WHEN 'NO' THEN 'not null' END, column_default) AS "Value"
            FROM information_schema.columns WHERE table_schema = {0} AND table_name = 'logbird_outbox' ORDER BY column_name
            """, database.Schema.Name).ToListAsync();
        Assert.Equal(
            [
                "attempts integer not null 0",
                "available_at timestamp with time zone not null now()",
                "body text not null",
                "corrected_by text",
                "created_at timestamp with time zone not null clock_timestamp()",
                "dismiss_reason text",
                "id text not null",
                "last_attempt_at timestamp with time zone",
                "last_error text",
                "last_status integer",
                "lease_token text",
                "reject_code text",
                "resolved_at timestamp with time zone",
                "seq bigint not null",
                "settled_at timestamp with time zone",
                "state text not null 'pending'::text",
                "warnings text",
            ],
            columns);
        var indexes = await db.Database.SqlQueryRaw<string>(
            """SELECT replace(indexdef, {0} || '.', '') AS "Value" FROM pg_indexes WHERE schemaname = {0} AND tablename = 'logbird_outbox' ORDER BY indexname""",
            database.Schema.Name).ToListAsync();
        Assert.Equal(
            [
                "CREATE INDEX logbird_outbox_delivered_idx ON logbird_outbox USING btree (settled_at, seq) WHERE (state = 'delivered'::text)",
                "CREATE UNIQUE INDEX logbird_outbox_id_key ON logbird_outbox USING btree (id)",
                "CREATE INDEX logbird_outbox_pending_idx ON logbird_outbox USING btree (available_at, seq) WHERE (state = 'pending'::text)",
                "CREATE UNIQUE INDEX logbird_outbox_pkey ON logbird_outbox USING btree (seq)",
                "CREATE INDEX logbird_outbox_rejected_idx ON logbird_outbox USING btree (seq) WHERE (state = 'rejected'::text)",
            ],
            indexes);
    }
}
