using System;
using System.Collections.Concurrent;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.DependencyInjection;

namespace Logbird.AspNetCore.Tests;

public partial class AspNetCoreTests
{
    [Theory]
    [InlineData("mutate")]
    [InlineData("replace")]
    [InlineData("oversized")]
    public async Task Parent_summary_keeps_reserved_id_and_ordinary_event_keeps_BeforeSend_rewrite(string mode)
    {
        await using var app = await App.StartAsync(a => a.MapPost("/", (IAuditLog audit) =>
        {
            audit.Record("child.created");
            return Results.NoContent();
        }), requests: o => o.AutoTrack = new RequestAuditOptions { AsParent = true }, options: o => o.BeforeSend = e =>
        {
            if (e.Action == "child.created")
            {
                e.Id = "rewritten-child";
                return e;
            }

            if (mode == "mutate")
            {
                e.Id = "rewritten-summary";
                return e;
            }

            return new AuditEvent(e.Action) { Id = mode == "oversized" ? new string('x', 1_100_000) : "rewritten-summary" };
        });
        using var response = await app.Http.PostAsync("/", null);
        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        var events = await app.FlushedEventsAsync();
        var child = Assert.Single(events, e => e.GetProperty("action").GetString() == "child.created");
        var summary = Assert.Single(events, e => e.GetProperty("action").GetString() == "http.post");
        Assert.Equal("rewritten-child", child.GetProperty("id").GetString());
        Assert.Equal(Parent(child), summary.GetProperty("id").GetString());
    }

    [Theory]
    [InlineData("no-content", 204)]
    [InlineData("ok", 200)]
    [InlineData("accepted", 202)]
    [InlineData("created", 201)]
    [InlineData("redirect", 302)]
    public async Task Normal_results_report_actual_status_without_explicitly_starting(string path, int status)
    {
        await using var app = await App.StartAsync(a =>
        {
            a.MapPost("/no-content", () => Results.NoContent());
            a.MapPost("/ok", () => Results.Ok());
            a.MapPost("/accepted", () => Results.Accepted());
            a.MapPost("/created", () => Results.Created("/new", null));
            a.MapPost("/redirect", () => Results.Redirect("/new"));
        }, requests: o => o.AutoTrack = new RequestAuditOptions());
        using var response = await app.Http.PostAsync("/" + path, null);
        var summary = Assert.Single(await app.FlushedEventsAsync());
        Assert.Equal(status, (int)response.StatusCode);
        Assert.Equal("success", summary.GetProperty("outcome").GetString());
        Assert.Equal(status, summary.GetProperty("metadata").GetProperty("status").GetInt32());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Started_response_with_abort_or_escape_has_no_summary_status(bool throws)
    {
        var expected = new InvalidOperationException("fictional.failure");
        expected.Data["code"] = 42L;
        Exception? escaped = null;
        var completed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var app = await App.StartAsync(
            a => a.MapPost("/", (RequestDelegate)(async http =>
            {
                await http.Response.StartAsync();
                if (throws)
                {
                    throw expected;
                }

                http.RequestAborted = new CancellationToken(canceled: true);
            })),
            requests: o => o.AutoTrack = new RequestAuditOptions(),
            pipeline: a => a.Use(async (http, next) =>
            {
                try
                {
                    await next(http);
                }
                catch (Exception error)
                {
                    escaped = error;
                }
                finally
                {
                    completed.SetResult();
                }
            }));
        using var response = await app.Http.PostAsync("/", null);
        await completed.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Same(throws ? expected : null, escaped);
        var summary = Assert.Single(await app.FlushedEventsAsync());
        Assert.Equal("failure", summary.GetProperty("outcome").GetString());
        var metadata = summary.GetProperty("metadata");
        if (throws)
        {
            Assert.Equal(42L, metadata.GetProperty("error").GetProperty("code").GetInt64());
        }

        Assert.False(metadata.TryGetProperty("status", out _));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Mounted_summary_keeps_path_base_and_dates_parent_at_start(bool asParent)
    {
        await using var app = await App.StartAsync(a => a.MapPost("/records", async (HttpContext http, IAuditLog audit) =>
        {
            await Task.Delay(20);
            audit.Record("first.action");
            await Task.Delay(20);
            await http.Response.WriteAsync("ok");
        }), requests: o => o.AutoTrack = new RequestAuditOptions { AsParent = asParent },
            pipeline: a => { a.UsePathBase("/myapp"); a.UseRouting(); });
        using var response = await app.Http.PostAsync("/myapp/records?q=unused", null);
        Assert.Equal("ok", await response.Content.ReadAsStringAsync());
        var events = await app.FlushedEventsAsync();
        var start = events[0].GetProperty("occurredAt").GetDateTimeOffset();
        var summaryTime = events[1].GetProperty("occurredAt").GetDateTimeOffset();
        Assert.Equal(asParent, summaryTime < start);
        Assert.Equal("/myapp/records", events[1].GetProperty("metadata").GetProperty("path").GetString());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Party_resolvers_that_return_null_or_throw_fall_back_for_events_and_carriers(bool throws)
    {
        var warnings = new ConcurrentQueue<Exception>();
        await using var app = await App.StartAsync(a => a.MapGet("/", (IAuditLog audit) =>
        {
            audit.Record("scope.fallback");
            var carrier = audit.Carrier();
            Assert.Equal("actor", carrier.Actor?.Id);
            Assert.Equal("tenant", carrier.Tenant?.Id);
            Assert.Equal("impersonator", carrier.Impersonator?.Id);
            return "ok";
        }), requests: o =>
        {
            o.ResolveActor = _ => Resolve<AuditActor>();
            o.ResolveTenant = _ => Resolve<AuditTenant>();
            o.ResolveImpersonator = _ => Resolve<AuditImpersonator>();
            o.Defaults = new AuditScope { Actor = AuditActor.User("actor"), Tenant = new("tenant"), Impersonator = new("impersonator") };
        }, options: o => o.OnError = warnings.Enqueue);
        using var response = await app.Http.GetAsync("/");
        response.EnsureSuccessStatusCode();
        var e = Assert.Single(await app.FlushedEventsAsync());
        Assert.Equal("actor", e.GetProperty("actor").GetProperty("id").GetString());
        Assert.Equal("tenant", e.GetProperty("tenant").GetProperty("id").GetString());
        Assert.Equal("impersonator", e.GetProperty("impersonator").GetProperty("id").GetString());
        Assert.Equal(throws ? 6 : 0, warnings.Count);

        T? Resolve<T>() where T : class => throws ? throw new InvalidOperationException() : null;
    }

    [Fact]
    public async Task Concurrent_first_set_and_carrier_share_operation_and_keep_both_patches()
    {
        await using var app = await App.StartAsync(a => a.MapGet("/", () => "ok"));
        await using var firstScope = app.Host.Services.CreateAsyncScope();
        await using var secondScope = app.Host.Services.CreateAsyncScope();
        var accessor = app.Host.Services.GetRequiredService<IHttpContextAccessor>();
        var http = new DefaultHttpContext { RequestServices = firstScope.ServiceProvider };
        using var reader = new FirstRequestId();
        http.Features.Set<IHttpRequestIdentifierFeature>(reader);
        accessor.HttpContext = http;
        try
        {
            var first = firstScope.ServiceProvider.GetRequiredService<IAuditLog>();
            var second = secondScope.ServiceProvider.GetRequiredService<IAuditLog>();
            var a = Task.Run(() => { first.Set(new AuditScope { Actor = AuditActor.User("actor") }); return first.Carrier(); });
            Assert.True(reader.Entered.Wait(TimeSpan.FromSeconds(5)));
            var b = Task.Run(() => { second.Set(new AuditScope { Tenant = new("tenant") }); return second.Carrier(); });
            // The second scope must still be waiting after 100 ms; the pause is cancelled either way.
            using var pause = new CancellationTokenSource();
            var early = await Task.WhenAny(b, Task.Delay(100, pause.Token));
            pause.Cancel();
            reader.Release.Set();
            var carriers = await Task.WhenAll(a, b);
            Assert.NotSame(b, early);
            Assert.Equal(carriers[0].OperationId, carriers[1].OperationId);
            var final = first.Carrier();
            Assert.Equal("actor", final.Actor?.Id);
            Assert.Equal("tenant", final.Tenant?.Id);
            Assert.Equal(1, reader.Reads);
        }
        finally
        {
            reader.Release.Set();
            accessor.HttpContext = null;
        }
    }

    [Fact]
    public async Task Existing_custom_log_and_untouched_job_carrier_keep_legacy_behavior()
    {
        IAuditLog legacy = new LegacyAuditLog();
        legacy.Set(new AuditScope { Tenant = new("tenant") });
        var capability = typeof(IAuditLog).GetProperty("SupportsScope");
        Assert.NotNull(capability);
        Assert.False(Assert.IsType<bool>(capability.GetValue(legacy)));
        await using var app = await App.StartAsync(a => a.MapGet("/", () => "ok"));
        var job = app.Host.Services.GetRequiredService<IAuditLogFactory>().ForJob(new AuditCarrier { ParentEventId = "inherited" });
        Assert.True(Assert.IsType<bool>(capability.GetValue(job)));
        Assert.Null(job.Carrier().ParentEventId);
        Assert.Equal("explicit", job.Carrier("explicit").ParentEventId);
        job.Set(new AuditScope { Context = new AuditScopeContext { ParentEventId = "scoped" } });
        Assert.Equal("scoped", job.Carrier().ParentEventId);
    }

    [Fact]
    public async Task Edge_geo_trims_ecmascript_whitespace_from_country_and_decoded_text()
    {
        await using var app = await App.StartAsync(a => a.MapGet("/", (IAuditLog audit) => audit.Record("geo.read")),
            requests: o => o.Geo = AuditGeoPreset.Vercel,
            pipeline: a => a.Use((http, next) =>
            {
                http.Request.Headers["X-Vercel-IP-Country"] = "\uFEFFfr\uFEFF";
                http.Request.Headers["X-Vercel-IP-City"] = "%EF%BB%BFParis%EF%BB%BF";
                return next(http);
            }));
        using var response = await app.Http.GetAsync("/");
        var e = Assert.Single(await app.FlushedEventsAsync());
        Assert.Equal("FR", Geo(e, "country"));
        Assert.Equal("Paris", Geo(e, "city"));
    }

    [Fact]
    public async Task Flush_after_the_server_pipeline_completes_includes_a_summary_even_when_body_arrives_first()
    {
        var releaseHandler = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var pipelineCompleted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var app = await App.StartAsync(a => a.MapPost("/", async (HttpContext http, IAuditLog audit) =>
        {
            audit.Record("action.recorded");
            await http.Response.WriteAsync("ok");
            await releaseHandler.Task.WaitAsync(TimeSpan.FromSeconds(5));
        }), requests: o => o.AutoTrack = new RequestAuditOptions { AsParent = true },
            pipeline: a => a.Use(async (http, next) =>
            {
                await next(http);
                pipelineCompleted.SetResult();
            }));
        using var request = new HttpRequestMessage(HttpMethod.Post, "/");
        using var response = await app.Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
        Assert.False(pipelineCompleted.Task.IsCompleted);
        Assert.Single(await app.FlushedEventsAsync());
        releaseHandler.SetResult();
        await pipelineCompleted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(new[] { "action.recorded", "http.post" },
            (await app.FlushedEventsAsync()).Select(e => e.GetProperty("action").GetString()));
    }

    private sealed class FirstRequestId : IHttpRequestIdentifierFeature, IDisposable
    {
        private int _reads;
        public int Reads => Volatile.Read(ref _reads);
        public ManualResetEventSlim Entered { get; } = new();
        public ManualResetEventSlim Release { get; } = new();

        public string TraceIdentifier
        {
            get
            {
                if (Interlocked.Increment(ref _reads) == 1)
                {
                    Entered.Set();
                    Release.Wait(TimeSpan.FromSeconds(5));
                }

                return "request";
            }
            set { }
        }

        public void Dispose()
        {
            Entered.Dispose();
            Release.Dispose();
        }
    }

    private sealed class LegacyAuditLog : IAuditLog
    {
        public string Record(string action, Action<AuditEvent>? configure = null, AuditFill? fill = null) => action;
        public string Record(AuditEvent auditEvent, AuditFill? fill = null) => auditEvent.Action;
        public AuditCarrier Carrier(string? parentEventId = null) => new();
    }
}
