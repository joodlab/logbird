using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Logbird.Delivery;
using Logbird.Tests;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace Logbird.EntityFrameworkCore.Tests;

/// <summary>
/// A theory that needs the TypeScript outbox and PostgreSQL. It is skipped without a checkout of the first, unless
/// <c>LOGBIRD_IT_REQUIRED</c> contains <c>typescript</c>.
/// </summary>
public sealed class TypeScriptTheoryAttribute : TheoryAttribute
{
    public TypeScriptTheoryAttribute() => Skip = TypeScriptOutbox.SkipReason;
}

/// <summary>As <see cref="TypeScriptTheoryAttribute"/>, without data.</summary>
public sealed class TypeScriptFactAttribute : FactAttribute
{
    public TypeScriptFactAttribute() => Skip = TypeScriptOutbox.SkipReason;
}

/// <summary>
/// The EF Core outbox and the TypeScript outbox work on one PostgreSQL table at the same time, each in its own process,
/// and send to one HTTP endpoint. What one of them stores, leases or leaves behind, the other must understand.
/// </summary>
public sealed class TypeScriptOutboxTests(WarehouseDatabase database) : IClassFixture<WarehouseDatabase>, IAsyncLifetime
{
    private const string TypeScript = "typescript";
    private const string DotNet = "dotnet";

    /// <summary>Text and numbers that two JSON writers could spell differently, as both of these write them.</summary>
    private const string Shared = """{"note":"غرفة 🛏 <b>&amp;'\" \u2028 \u0000 \ud800","large":1e+21,"small":1e-7,"half":0.5,"zero":0,"nested":[null,true,{"":[]}]}""";

    /// <summary>And numbers that JavaScript would change if it wrote the event again: .NET keeps the text it was given.</summary>
    private static readonly string Tricky = Shared[..^1] + ""","exact":12345678901234567890.10,"plain":1e21}""";

    private readonly FakeServer _server = new();
    private HttpFront _front = null!;
    private TypeScriptOutbox _typescript = null!;
    private AuditOutbox<WarehouseContext> _dotnet = null!;

    public async Task InitializeAsync()
    {
        _front = new HttpFront(_server);
        _typescript = new TypeScriptOutbox(database.Schema.Name, _front.Endpoint);
        await database.Sql("TRUNCATE $outbox");
        _dotnet = new AuditOutbox<WarehouseContext>(() => database.Open(), new OutboxOptions
        {
            Endpoint = _front.Endpoint,
            IngestKey = "lb_ingest_fictional",
            Name = "shared",
            BatchSize = 7,
            RequestTimeout = TimeSpan.FromSeconds(20),
        });
    }

    public Task DisposeAsync()
    {
        _typescript?.Dispose();
        _dotnet?.Dispose();
        _front.Dispose();
        _server.Dispose();
        return Task.CompletedTask;
    }

    private static string Other(string side) => side == TypeScript ? DotNet : TypeScript;

    private static AuditEvent Received(string id, string? metadata = null)
    {
        var received = new AuditEvent("stock.received") { Id = id };
        foreach (var (name, value) in JsonNode.Parse(metadata ?? Tricky)!.AsObject())
        {
            received.Metadata[name] = value?.DeepClone();
        }

        return received;
    }

    /// <summary>Replaces the table with the one that <paramref name="side"/> creates.</summary>
    private async Task CreateTableAsync(string side)
    {
        await database.Sql("DROP TABLE $outbox");
        await database.Sql(side == TypeScript ? (string)(await _typescript.CallAsync("ddl", database.Schema.Name + ".logbird_outbox"))! : database.CreateOutboxSql());
    }

    private async Task StoreAsync(string side, params string[] ids)
    {
        if (side == TypeScript)
        {
            var events = ids.Select(id => $$"""{"id":"{{id}}","action":"stock.received","metadata":{{Tricky}}}""");
            await _typescript.CallJsonAsync("transaction", $"[{string.Join(',', events)}]");
            return;
        }

        await using var db = database.Open();
        foreach (var id in ids)
        {
            _dotnet.Add(db, Received(id));
        }

        await db.SaveChangesAsync();
    }

    /// <summary>Drains, and returns how many requests were made and events delivered, rejected and left.</summary>
    private async Task<(int Requests, int Delivered, int Rejected, int Unsettled)> DrainAsync(string side)
    {
        if (side == DotNet)
        {
            var summary = await _dotnet.DrainAsync();
            return (summary.Requests, summary.Delivered, summary.Rejected, summary.Unsettled);
        }

        var answer = (await _typescript.CallAsync("drain"))!;
        return ((int)answer["requests"]!, (int)answer["delivered"]!, (int)answer["rejected"]!, (int)answer["unsettled"]!);
    }

    private async Task<JsonNode> HealthAsync(string side)
        => side == DotNet ? JsonSerializer.SerializeToNode(await _dotnet.GetHealthAsync())! : (await _typescript.CallAsync("health"))!;

    private async Task<List<OutboxEntry>> EntriesAsync()
    {
        await using var db = database.Open();
        return await db.Outbox.AsNoTracking().OrderBy(entry => entry.Position).ToListAsync();
    }

    private async Task<string> StatesAsync() => string.Join(' ', (await EntriesAsync()).Select(entry => $"{entry.Id}:{entry.State}"));

    private Task Elapse() => database.Sql("UPDATE $outbox SET available_at = available_at - interval '10 minutes' WHERE state = 'pending'");

    private static string Sender(CapturedRequest request) => request.Header("X-Logbird-SDK")!.Split('/')[0];

    /// <summary>The table's columns, constraints and indexes as PostgreSQL describes them, without the schema's name.</summary>
    private static async Task<string> DescribeAsync(NpgsqlConnection connection, string schema)
    {
        await using var command = new NpgsqlCommand(
            """
            SELECT string_agg(line, E'\n' ORDER BY line) FROM (
              SELECT format('column %s %s %s null=%s default=%s identity=%s', ordinal_position, column_name, data_type, is_nullable, column_default, identity_generation) AS line
                FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'logbird_outbox'
              UNION ALL SELECT format('constraint %s %s', conname, pg_get_constraintdef(oid)) FROM pg_constraint
                WHERE conrelid = format('%I.logbird_outbox', $1)::regclass AND contype <> 'n'
              UNION ALL SELECT replace(indexdef, $1 || '.', '') FROM pg_indexes WHERE schemaname = $1 AND tablename = 'logbird_outbox'
            ) described
            """, connection);
        command.Parameters.Add(new NpgsqlParameter { Value = schema });
        return (string)(await command.ExecuteScalarAsync())!;
    }

    [TypeScriptFact]
    public async Task Both_create_the_same_table()
    {
        var (typescript, dotnet) = (database.Schema.Name + "_ts", database.Schema.Name + "_ef");
        var ddl = (string)(await _typescript.CallAsync("ddl", typescript + ".logbird_outbox"))!;
        await using var other = WarehouseDatabase.Open(new WarehouseSchema(dotnet));
        await using var connection = new NpgsqlConnection(WarehouseDatabase.ConnectionString);
        await connection.OpenAsync();

        // Rolled back at the end: the schemas exist only for this comparison.
        await using var transaction = await connection.BeginTransactionAsync();
        await using (var create = new NpgsqlCommand($"CREATE SCHEMA {typescript}; {ddl} {other.Database.GenerateCreateScript()}", connection))
        {
            await create.ExecuteNonQueryAsync();
        }

        // EF Core's default for a generated key. Neither outbox writes the column.
        var table = await DescribeAsync(connection, typescript);
        Assert.Contains("column 1 seq bigint null=NO default= identity=ALWAYS", table, StringComparison.Ordinal);
        Assert.Equal(table.Replace("identity=ALWAYS", "identity=BY DEFAULT", StringComparison.Ordinal), await DescribeAsync(connection, dotnet));
    }

    [TypeScriptFact]
    public async Task Both_spell_the_same_values_alike()
    {
        // TypeScript keeps the order of the keys it is given. These are in the order .NET writes them.
        await _typescript.CallJsonAsync("enqueueStandalone", $$"""[{"id":"same","action":"stock.received","occurredAt":"2026-12-01T10:00:00.000Z","context":{},"metadata":{{Shared}}}]""");
        var received = Received("same", Shared);
        received.OccurredAt = new DateTimeOffset(2026, 12, 1, 10, 0, 0, TimeSpan.Zero);

        Assert.Equal(Assert.Single(await EntriesAsync()).Body, new EventPreparer().Prepare(received).Json);

        // So the second one is recognized as the same event. Other bytes for a stored id are refused.
        await _dotnet.EnqueueStandaloneAsync(received);
        Assert.Equal("same:Pending", await StatesAsync());
    }

    [TypeScriptTheory]
    [InlineData(TypeScript)]
    [InlineData(DotNet)]
    public async Task What_one_leaves_unsettled_the_other_sends_unchanged(string first)
    {
        await CreateTableAsync(first);
        await StoreAsync(first, "a", "b", "c");
        var stored = (await EntriesAsync()).ToDictionary(entry => entry.Id, entry => entry.Body);
        _server.Then(request =>
        {
            int At(string id) => Array.IndexOf(request.Ids, id);
            var answer = FakeServer.Json(HttpStatusCode.ServiceUnavailable, JsonSerializer.Serialize(new
            {
                error = new
                {
                    code = "ingest_pending",
                    message = "settling",
                    details = new
                    {
                        accepted = 1,
                        ids = new[] { "a" },
                        rejected = new[] { new { index = At("c"), code = "invalid_event", reason = "invalid_event: fictional" } },
                        warnings = new object[] { new { index = At("a"), code = "targets_truncated", reason = "fictional" }, new { index = At("a"), reason = "fictional" } },
                        indices = new[] { At("b") },
                        eventIds = new[] { "b" },
                    },
                },
            }));
            answer.Headers.TryAddWithoutValidation("Retry-After", "60");
            return answer;
        });

        Assert.Equal((1, 1, 1, 1), await DrainAsync(first));
        Assert.Equal("a:Delivered b:Pending c:Rejected", await StatesAsync());
        var entries = await EntriesAsync();
        Assert.Equal(("targets_truncated,adjusted", "invalid_event"), (entries[0].Warnings, entries[2].RejectCode));
        Assert.Equal(("ingest_pending", 503, 1, null), (entries[1].LastError, entries[1].LastStatus, entries[1].Attempts, entries[1].LeaseToken));
        Assert.InRange(entries[1].AvailableAt - entries[1].LastAttemptAt!.Value, TimeSpan.FromSeconds(55), TimeSpan.FromSeconds(80));

        // The other one keeps to the wait the server asked for, then finishes the event with the same bytes.
        Assert.Equal((0, 0, 0, 0), await DrainAsync(Other(first)));
        await Elapse();
        Assert.Equal((1, 1, 0, 0), await DrainAsync(Other(first)));
        Assert.Equal("a:Delivered b:Delivered c:Rejected", await StatesAsync());
        var requests = _server.Requests.ToArray();
        Assert.Equal([first, Other(first)], requests.Select(Sender));
        Assert.Equal(stored["b"], requests[0].RawEvents[Array.IndexOf(requests[0].Ids, "b")]);
        Assert.Equal($$"""{"events":[{{stored["b"]}}]}""", requests[1].Text);
        var settled = (await EntriesAsync())[1];
        Assert.Equal((stored["b"], 2, null, null), (settled.Body, settled.Attempts, settled.LastError, settled.LeaseToken));
    }

    [TypeScriptTheory]
    [InlineData(TypeScript)]
    [InlineData(DotNet)]
    public async Task The_other_takes_over_from_a_killed_process_after_its_lease(string killed)
    {
        await StoreAsync(killed, "crash-1", "crash-2");
        string sent;
        using (var silent = new SilentServer())
        {
            if (killed == TypeScript)
            {
                using var worker = new TypeScriptOutbox(database.Schema.Name, new Uri(silent.Endpoint));
                var drain = worker.CallAsync("drain");
                sent = await silent.ReceiveAsync();
                worker.Kill();
                await Assert.ThrowsAsync<InvalidOperationException>(() => drain);
            }
            else
            {
                using var worker = CrashChild.Start("drain", database.Schema.Name, silent.Endpoint);
                sent = await silent.ReceiveAsync();
                worker.Kill();
                await worker.WaitForExitAsync();
            }
        }

        var other = Other(killed);
        Assert.Equal((2, 0), await Leases());
        Assert.Equal((0, 0, 0, 0), await DrainAsync(other));
        await Elapse();
        Assert.Equal((0, 2), await Leases());
        Assert.Equal((1, 2, 0, 0), await DrainAsync(other));

        // One statement stored both events, but it does not promise an order. Each event's own bytes are the same.
        using var before = JsonDocument.Parse(sent);
        Assert.Equal(
            before.RootElement.GetProperty("events").EnumerateArray().Select(item => item.GetRawText()).Order(StringComparer.Ordinal),
            Assert.Single(_server.Requests).RawEvents.Order(StringComparer.Ordinal));

        async Task<(int InFlight, int Interrupted)> Leases()
        {
            var pending = (await HealthAsync(other))["pending"]!;
            return ((int)pending["inFlight"]!, (int)pending["interrupted"]!);
        }
    }

    [TypeScriptTheory]
    [InlineData(TypeScript, false)]
    [InlineData(DotNet, false)]
    [InlineData(TypeScript, true)]
    [InlineData(DotNet, true)]
    public async Task A_late_answer_counts_only_as_a_receipt(string slow, bool delivered)
    {
        await StoreAsync(slow, "slow");
        var arrived = new TaskCompletionSource[] { new(), new() };
        var answers = new TaskCompletionSource<HttpResponseMessage>[] { new(), new() };
        foreach (var index in new[] { 0, 1 })
        {
            _server.ThenAsync(request =>
            {
                arrived[index].SetResult();
                return answers[index].Task;
            });
        }

        var late = DrainAsync(slow);
        await arrived[0].Task.WaitAsync(TimeSpan.FromSeconds(30));
        await Elapse();
        var current = DrainAsync(Other(slow));
        await arrived[1].Task.WaitAsync(TimeSpan.FromSeconds(30));
        var lease = Assert.Single(await EntriesAsync()).LeaseToken;

        // The first request is answered while the other process holds the lease.
        answers[0].SetResult(delivered ? FakeServer.Accept(_server.Requests.First()) : FakeServer.Json(HttpStatusCode.InternalServerError, "{}"));
        await late;
        var entry = Assert.Single(await EntriesAsync());
        Assert.Equal(delivered ? (OutboxState.Delivered, null) : (OutboxState.Pending, lease), (entry.State, entry.LeaseToken));

        answers[1].SetResult(delivered ? FakeServer.Json(HttpStatusCode.InternalServerError, "{}") : FakeServer.Accept(_server.Requests.Last()));
        await current;
        Assert.Equal("slow:Delivered", await StatesAsync());
        Assert.Equal(2, _server.Requests.Count);
        Assert.Single(_server.Requests.Select(request => request.Text).Distinct());
    }

    [TypeScriptTheory]
    [InlineData(TypeScript)]
    [InlineData(DotNet)]
    public async Task Concurrent_workers_send_each_event_once(string first)
    {
        const int Events = 280;
        await CreateTableAsync(first);
        var ids = Enumerable.Range(0, Events).Select(index => "e" + index).ToArray();
        await StoreAsync(first, ids[..(Events / 2)]);
        await StoreAsync(Other(first), ids[(Events / 2)..]);
        var stored = (await EntriesAsync()).ToDictionary(entry => entry.Id, entry => entry.Body);

        // Nobody is answered before both have claimed, so the claims do overlap.
        var both = new TaskCompletionSource();
        _server.Fallback = async request =>
        {
            if (_server.Requests.Select(Sender).Distinct().Count() == 2)
            {
                both.TrySetResult();
            }

            await both.Task.WaitAsync(TimeSpan.FromSeconds(30));
            await Task.Delay(5);
            return FakeServer.Accept(request);
        };
        using var second = new TypeScriptOutbox(database.Schema.Name, _front.Endpoint);
        var typescript = second.CallAsync("drain");
        var drains = await Task.WhenAll(DrainAsync(TypeScript), DrainAsync(DotNet), DrainAsync(DotNet));
        Assert.Equal(Events, drains.Sum(drain => drain.Delivered) + (int)(await typescript)!["delivered"]!);

        var sent = _server.Requests.SelectMany(request => request.Ids.Zip(request.RawEvents)).ToList();
        Assert.Equal(Events, sent.Count);
        Assert.Equal(stored, sent.ToDictionary(pair => pair.First, pair => pair.Second));
        Assert.All(await EntriesAsync(), entry => Assert.Equal((OutboxState.Delivered, 1), (entry.State, entry.Attempts)));
    }

    [TypeScriptTheory]
    [InlineData("SELECT 1")]
    [InlineData("INSERT INTO $outbox (id, body) VALUES ('new', '{}')")]
    [InlineData("INSERT INTO $outbox (id, body, state, settled_at) VALUES ('done', '{}', 'delivered', now() - interval '61.4567 seconds')")]
    [InlineData("INSERT INTO $outbox (id, body, created_at, available_at) VALUES ('late', '{}', now() - interval '400 seconds', now() - interval '400 seconds')")]
    [InlineData("""
        INSERT INTO $outbox (id, body, created_at, available_at, attempts, last_attempt_at, last_error, last_status, lease_token) VALUES
          ('refused-1', '{}', now() - interval '2000.5 seconds', now() + interval '1 minute', 4, now() - interval '30 seconds', 'ingest_http_error', 401, NULL),
          ('refused-2', '{}', now(), now() + interval '1 minute', 1, now() - interval '20 seconds', 'ingest_http_error', 401, NULL),
          ('limited', '{}', now(), now() + interval '1 minute', 1, now() - interval '20 seconds', 'ingest_http_error', 429, NULL),
          ('redirected', '{}', now(), now() + interval '1 minute', 1, now() - interval '20 seconds', 'ingest_redirect', 308, NULL),
          ('settling', '{}', now(), now() + interval '1 minute', 1, now() - interval '20 seconds', 'ingest_pending', 503, NULL),
          ('timed-out', '{}', now(), now() + interval '1 minute', 1, now() - interval '20 seconds', 'ingest_timeout', NULL, NULL),
          ('sending', '{}', now(), now() + interval '1 minute', 1, now(), NULL, NULL, 'one'),
          ('interrupted', '{}', now(), now() - interval '1 minute', 1, now() - interval '2 minutes', NULL, NULL, 'two');
        INSERT INTO $outbox (id, body, state, settled_at, reject_code, resolved_at, dismiss_reason) VALUES
          ('invalid-1', '{}', 'rejected', now() - interval '3 days', 'invalid_event', NULL, NULL),
          ('invalid-2', '{}', 'rejected', now(), 'invalid_event', NULL, NULL),
          ('conflict', '{}', 'rejected', now(), 'id_conflict', NULL, NULL),
          ('dismissed', '{}', 'rejected', now() - interval '9 days', 'other', now(), 'fictional');
        """)]
    public async Task Both_report_the_same_health(string arrange)
    {
        await database.Sql(arrange.Replace("{", "{{", StringComparison.Ordinal).Replace("}", "}}", StringComparison.Ordinal));
        var (typescript, dotnet) = (await HealthAsync(TypeScript), await HealthAsync(DotNet));
        var (earlier, later) = (Clock(typescript), Clock(dotnet));
        Assert.InRange(later.Read - earlier.Read, TimeSpan.Zero, TimeSpan.FromSeconds(30));
        Assert.InRange((later.Age ?? 0) - (earlier.Age ?? 0), 0, 30);
        Assert.Equal(earlier.Age is null, later.Age is null);
        Assert.Equal(typescript.ToJsonString(), dotnet.ToJsonString());

        // Takes out the two values that depend on when the report was read.
        static (DateTimeOffset Read, long? Age) Clock(JsonNode health)
        {
            var values = ((DateTimeOffset)health["checkedAt"]!, (long?)health["pending"]!["oldestAgeSeconds"]);
            health["checkedAt"] = health["pending"]!["oldestAgeSeconds"] = null;
            return values;
        }
    }

    [TypeScriptTheory]
    [InlineData(TypeScript)]
    [InlineData(DotNet)]
    public async Task One_repairs_what_the_other_had_rejected(string first)
    {
        await StoreAsync(first, "corrected", "dismissed", "requeued");
        _server.Then(request => FakeServer.Accept(request, (0, "invalid_event"), (1, "invalid_event"), (2, "invalid_event")));
        Assert.Equal((1, 0, 3, 0), await DrainAsync(first));
        var original = (await EntriesAsync()).ToDictionary(entry => entry.Id, entry => entry.Body);

        if (first == DotNet)
        {
            Assert.Equal("fixed", (string?)await _typescript.CallAsync("correct", "corrected", new { id = "fixed", action = "stock.received" }));
            Assert.Equal("""["dismissed"]""", (await _typescript.CallAsync("dismiss", new[] { "dismissed" }, "fictional"))!.ToJsonString());
            Assert.Equal("""["requeued"]""", (await _typescript.CallAsync("requeue", new[] { "requeued", "corrected" }.AsEnumerable()))!.ToJsonString());
        }
        else
        {
            Assert.Equal("fixed", await _dotnet.CorrectAsync("corrected", new AuditEvent("stock.received") { Id = "fixed" }));
            Assert.Equal(["dismissed"], await _dotnet.DismissAsync(["dismissed"], "fictional"));
            Assert.Equal(["requeued"], await _dotnet.RequeueAsync(["requeued", "corrected"]));
        }

        Assert.Equal(0, (int)(await HealthAsync(first))["rejected"]!["unresolved"]!);
        Assert.Equal((1, 2, 0, 0), await DrainAsync(first));
        Assert.Equal("corrected:Rejected dismissed:Rejected requeued:Delivered fixed:Delivered", await StatesAsync());
        var entries = (await EntriesAsync()).ToDictionary(entry => entry.Id);
        Assert.Equal(("fixed", "fictional"), (entries["corrected"].CorrectedBy, entries["dismissed"].DismissReason));
        Assert.All(original, pair => Assert.Equal(pair.Value, entries[pair.Key].Body));
        Assert.Equal("corrected", (string?)JsonNode.Parse(entries["fixed"].Body)!["context"]!["parentEventId"]);
        Assert.Equal(original["requeued"], _server.Requests.Last().RawEvents[Array.IndexOf(_server.Requests.Last().Ids, "requeued")]);
    }
}
