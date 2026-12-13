using System;
using System.Collections.Concurrent;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;

namespace Logbird.AspNetCore.Tests;

public partial class AspNetCoreTests
{
    [Fact]
    public async Task Unchanged_metadata_still_counts_against_the_scope_budget_until_removed()
    {
        var warnings = new ConcurrentQueue<Exception>();
        await using var app = await App.StartAsync(_ => { }, options: o => o.OnError = warnings.Enqueue);
        var job = app.Host.Services.GetRequiredService<IAuditLogFactory>().ForJob(new AuditCarrier { Actor = AuditActor.User("original") });
        job.Set(new AuditScope { Metadata = new JsonObject { ["large"] = new string('x', 64_000) } });
        var patch = new AuditScope { Actor = AuditActor.User("later", new string('n', 2_000)) };
        job.Set(patch);
        Assert.Equal("original", job.Carrier().Actor?.Id);
        job.Set(new AuditScope { RemoveMetadataKey = "large" });
        job.Set(patch);
        Assert.Equal("later", job.Carrier().Actor?.Id);
        Assert.True(await app.Client.FlushAsync());
        Assert.Equal("capture_failed", Assert.IsType<LogbirdEventWarning>(Assert.Single(warnings)).Reason);
    }

    [Fact]
    public async Task Removing_a_scoped_key_reveals_defaults_and_keeps_other_keys_and_prior_events()
    {
        await using var app = await App.StartAsync(a => a.MapPost("/", (IAuditLog audit) =>
        {
            audit.Set(new AuditScope { Metadata = new JsonObject { ["region"] = "local", ["other"] = 7 } });
            audit.Record("scope.before");
            audit.Set(new AuditScope { RemoveMetadataKey = "region" });
            audit.Record("scope.removed");
            audit.Set(new AuditScope { RemoveMetadataKey = "other", Metadata = new JsonObject { ["other"] = null } });
            audit.Record("scope.null");
        }), requests: o => o.Defaults = new AuditScope { Metadata = new JsonObject { ["region"] = "default" } });
        using var response = await app.Http.PostAsync("/", null);
        var events = await app.FlushedEventsAsync();
        Assert.Equal("local", events[0].GetProperty("metadata").GetProperty("region").GetString());
        Assert.Equal("default", events[1].GetProperty("metadata").GetProperty("region").GetString());
        Assert.Equal(7, events[1].GetProperty("metadata").GetProperty("other").GetInt32());
        Assert.Equal(JsonValueKind.Null, events[2].GetProperty("metadata").GetProperty("other").ValueKind);
    }

    [Fact]
    public async Task Route_templates_hide_values_and_unmatched_paths_with_mixed_case_method_configuration()
    {
        await using var app = await App.StartAsync(a => a.MapPost("/orders/{id}", () => Results.Ok()),
            requests: o => o.AutoTrack = new RequestAuditOptions { Methods = ["pOsT"], UseRouteTemplate = true });
        using var matched = await app.Http.PostAsync("/orders/private-id?token=private", null);
        using var unmatched = await app.Http.PostAsync("/unmatched/private-id", null);
        var events = await app.FlushedEventsAsync();
        Assert.Equal(2, events.Length);
        Assert.Equal("/orders/{id}", events[0].GetProperty("metadata").GetProperty("path").GetString());
        Assert.False(events[1].GetProperty("metadata").TryGetProperty("path", out _));
        Assert.All(events, e => Assert.DoesNotContain("private", e.GetRawText()));
    }

    [Fact]
    public async Task Client_limits_keep_valid_fields_and_explicit_null_suppresses_request_and_job_defaults()
    {
        var warnings = new ConcurrentQueue<Exception>();
        await using var app = await App.StartAsync(a => a.MapPost("/", (IAuditLog audit) =>
        {
            audit.Record("client.default");
            audit.Record("client.clear", e => e.Context.Client = null);
            audit.Record("client.own", e => e.Context.Client = new AuditClient
            {
                Browser = new AuditClientProduct { Name = new string('n', 128), Version = new string('v', 65) },
                Os = new AuditClientProduct { Name = new string('s', 129), Version = new string('v', 64) },
                Device = new string('d', 65),
            });
        }), requests: o => o.Defaults = new AuditScope
        {
            Context = new AuditScopeContext { Client = new AuditClient { Device = "desktop" } },
        }, options: o => o.OnError = warnings.Enqueue);
        using var response = await app.Http.PostAsync("/", null);
        var job = app.Host.Services.GetRequiredService<IAuditLogFactory>().ForJob(null);
        job.Record("job.clear", e => e.Context.Client = null);
        job.Set(new AuditScope { Context = new AuditScopeContext { Client = null } });
        job.Record("job.scope.clear");
        var events = await app.FlushedEventsAsync();
        Assert.Equal(5, events.Length);
        Assert.Equal("desktop", events[0].GetProperty("context").GetProperty("client").GetProperty("device").GetString());
        foreach (var i in new[] { 1, 3, 4 })
        {
            Assert.False(events[i].GetProperty("context").TryGetProperty("client", out _));
        }

        var client = events[2].GetProperty("context").GetProperty("client");
        Assert.Equal(128, client.GetProperty("browser").GetProperty("name").GetString()!.Length);
        Assert.Equal(64, client.GetProperty("os").GetProperty("version").GetString()!.Length);
        Assert.False(client.GetProperty("browser").TryGetProperty("version", out _));
        Assert.False(client.GetProperty("os").TryGetProperty("name", out _));
        Assert.False(client.TryGetProperty("device", out _));
        Assert.Equal(3, warnings.Count);
        Assert.All(warnings, warning => Assert.Equal("client_invalid", Assert.IsType<LogbirdEventWarning>(warning).Reason));
    }

    [Fact]
    public async Task Set_applies_to_later_events_only_with_event_scope_resolver_and_defaults_precedence()
    {
        var resolverCalls = 0;
        await using var app = await App.StartAsync(a => a.MapPost("/", (IAuditLog audit) =>
        {
            audit.Record("before.set");
            var nested = new JsonObject { ["value"] = 1 };
            var converted = new ScopedValue("original");
            var jsonOptions = new JsonSerializerOptions { TypeInfoResolver = new DefaultJsonTypeInfoResolver() };
            audit.Set(new AuditScope
            {
                Actor = AuditActor.User("scoped-actor"),
                Tenant = new AuditTenant("scoped-tenant"),
                Metadata = new JsonObject
                {
                    ["nested"] = nested,
                    ["converted"] = JsonValue.Create(converted, (JsonTypeInfo<ScopedValue>)jsonOptions.GetTypeInfo(typeof(ScopedValue))),
                    ["step"] = 2,
                },
                Context = new AuditScopeContext { Ip = "198.51.100.2", ParentEventId = "scoped-parent" },
            });
            nested["value"] = 99;
            converted.Text = "later";
            var carrier = audit.Carrier();
            Assert.Equal("scoped-actor", carrier.Actor!.Id);
            Assert.Equal("scoped-tenant", carrier.Tenant!.Id);
            Assert.Equal("scoped-parent", carrier.ParentEventId);
            Assert.Equal("op-supplied", carrier.OperationId);
            Assert.Equal("request-supplied", carrier.RequestId);

            audit.Record(new AuditEvent("after.set"));
            audit.Record("event.wins", e =>
            {
                e.Actor = AuditActor.User("event-actor");
                e.Context.Ip = "198.51.100.3";
                e.Context.ParentEventId = "event-parent";
                e.Metadata["step"] = 3;
                e.Target("invoice", "inv-1");
            });
            return Results.Text("ok");
        }), requests: o =>
        {
            o.UseOperationHeader = true;
            o.UseRequestIdHeader = true;
            o.ResolveActor = _ => { resolverCalls++; return AuditActor.User("resolved-actor"); };
            o.Defaults = new AuditScope
            {
                Actor = AuditActor.User("default-actor"),
                Tenant = new AuditTenant("default-tenant"),
                Metadata = new JsonObject { ["step"] = 1, ["keep"] = true },
                Context = new AuditScopeContext { ParentEventId = "default-parent", Geo = new AuditGeo { Country = "SA" } },
            };
        });
        using var request = new HttpRequestMessage(HttpMethod.Post, "/");
        request.Headers.Add("X-Logbird-Operation", "op-supplied");
        request.Headers.Add("X-Request-Id", "request-supplied");
        using var response = await app.Http.SendAsync(request);
        response.EnsureSuccessStatusCode();
        var events = await app.FlushedEventsAsync();
        Assert.Equal(3, events.Length);
        Assert.Equal(1, resolverCalls);
        Assert.Equal(new[] { "resolved-actor", "scoped-actor", "event-actor" }, events.Select(e => e.GetProperty("actor").GetProperty("id").GetString()));
        Assert.Equal(new[] { "default-tenant", "scoped-tenant", "scoped-tenant" }, events.Select(e => e.GetProperty("tenant").GetProperty("id").GetString()));
        Assert.Equal(new[] { "default-parent", "scoped-parent", "event-parent" }, events.Select(e => e.GetProperty("context").GetProperty("parentEventId").GetString()));
        Assert.Equal(new[] { "203.0.113.9", "198.51.100.2", "198.51.100.3" }, events.Select(e => e.GetProperty("context").GetProperty("ip").GetString()));
        Assert.Equal(new[] { 1, 2, 3 }, events.Select(e => e.GetProperty("metadata").GetProperty("step").GetInt32()));
        Assert.All(events, e =>
        {
            Assert.True(e.GetProperty("metadata").GetProperty("keep").GetBoolean());
            Assert.Equal("op-supplied", e.GetProperty("context").GetProperty("operationId").GetString());
            Assert.Equal("request-supplied", e.GetProperty("context").GetProperty("requestId").GetString());
            Assert.Equal("SA", e.GetProperty("context").GetProperty("geo").GetProperty("country").GetString());
        });
        Assert.False(events[0].TryGetProperty("targets", out _));
        Assert.False(events[1].TryGetProperty("targets", out _));
        Assert.Single(events[2].GetProperty("targets").EnumerateArray());
        Assert.Equal(1, events[1].GetProperty("metadata").GetProperty("nested").GetProperty("value").GetInt32());
        Assert.Equal("original", events[1].GetProperty("metadata").GetProperty("converted").GetString());
    }

    [Fact]
    public async Task A_bad_set_or_one_scope_over_64_KiB_keeps_the_previous_job_scope()
    {
        var warnings = new ConcurrentQueue<Exception>();
        await using var app = await App.StartAsync(a => a.MapGet("/", () => "ok"),
            requests: r => r.Defaults = new AuditScope { Tenant = new AuditTenant("default"), Context = new AuditScopeContext { Geo = new AuditGeo { Country = "FR" } } },
            options: o => o.OnError = warnings.Enqueue);
        var factory = app.Host.Services.GetRequiredService<IAuditLogFactory>();
        var audit = factory.ForJob(new AuditCarrier { ParentEventId = "inherited", OperationId = "op-1", RequestId = "req-1" });
        audit.Set(new AuditScope { Metadata = new JsonObject { ["a"] = new string('x', 34_000) }, Actor = AuditActor.System("before") });
        audit.Set(new AuditScope { Metadata = new JsonObject { ["b"] = new string('y', 34_000) }, Actor = AuditActor.System("budget") });
        var jsonOptions = new JsonSerializerOptions { TypeInfoResolver = new DefaultJsonTypeInfoResolver() };
        audit.Set(new AuditScope
        {
            Actor = AuditActor.System("bad"),
            Metadata = new JsonObject
            {
                ["bad"] = JsonValue.Create(new ScopedValue(null), (JsonTypeInfo<ScopedValue>)jsonOptions.GetTypeInfo(typeof(ScopedValue))),
            },
        });
        audit.Set(new AuditScope { Context = new AuditScopeContext { ParentEventId = null, Geo = null } });
        audit.Record("job.sent");
        Assert.Equal("before", audit.Carrier().Actor!.Id);
        Assert.Null(audit.Carrier().ParentEventId);
        Assert.Equal("explicit", audit.Carrier("explicit").ParentEventId);
        var e = Assert.Single(await app.FlushedEventsAsync());
        Assert.Equal("before", e.GetProperty("actor").GetProperty("id").GetString());
        Assert.Equal("default", e.GetProperty("tenant").GetProperty("id").GetString());
        Assert.Equal("op-1", e.GetProperty("context").GetProperty("operationId").GetString());
        Assert.Equal("req-1", e.GetProperty("context").GetProperty("requestId").GetString());
        Assert.False(e.GetProperty("context").TryGetProperty("parentEventId", out _));
        Assert.False(e.GetProperty("context").TryGetProperty("geo", out _));
        Assert.Equal(34_000, e.GetProperty("metadata").GetProperty("a").GetString()!.Length);
        Assert.False(e.GetProperty("metadata").TryGetProperty("b", out _));
        Assert.False(e.GetProperty("metadata").TryGetProperty("bad", out _));
        Assert.Equal(new[] { "capture_failed", "capture_failed" }, warnings.Cast<LogbirdEventWarning>().Select(w => w.Reason));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Summary_is_always_a_root_and_parent_mode_pins_the_operation_and_counts_actions(bool asParent)
    {
        AuditCarrier? beforeSet = null;
        AuditCarrier? afterClear = null;
        await using var app = await App.StartAsync(a => a.MapPost("/records", async (HttpContext http, IAuditLog audit) =>
        {
            http.Request.Headers["X-Logbird-Operation"] = "changed-after-start";
            var first = audit.Record("first.action");
            beforeSet = audit.Carrier();
            audit.Set(new AuditScope
            {
                Context = new AuditScopeContext { ParentEventId = first },
                Metadata = new JsonObject { ["status"] = 499, ["error"] = "scope cannot provide this" },
            });
            audit.Record("second.action");
            audit.Set(new AuditScope { Context = new AuditScopeContext { ParentEventId = null } });
            afterClear = audit.Carrier();
            audit.Record("third.action");
            audit.Set(new AuditScope { Context = new AuditScopeContext { ParentEventId = first } });
            audit.Record("fourth.action", e => e.Context.ParentEventId = null);
            await http.Response.WriteAsync("ok");
        }), requests: o =>
        {
            o.UseOperationHeader = true;
            o.AutoTrack = new RequestAuditOptions { AsParent = asParent };
        });
        using var request = new HttpRequestMessage(HttpMethod.Post, "/records?private=ignored");
        request.Headers.Add("X-Logbird-Operation", "pinned-op");
        using var response = await app.Http.SendAsync(request);
        Assert.Equal("ok", await response.Content.ReadAsStringAsync());
        var events = await app.FlushedEventsAsync();
        Assert.Equal(new[] { "first.action", "second.action", "third.action", "fourth.action", "http.post" }, events.Select(e => e.GetProperty("action").GetString()));
        Assert.All(events, e => Assert.Equal("pinned-op", e.GetProperty("context").GetProperty("operationId").GetString()));
        var summary = events[^1];
        var summaryId = summary.GetProperty("id").GetString();
        Assert.Equal(asParent ? summaryId : null, beforeSet!.ParentEventId);
        Assert.Null(afterClear!.ParentEventId);
        Assert.Equal(asParent ? summaryId : null, Parent(events[0]));
        Assert.Equal(events[0].GetProperty("id").GetString(), Parent(events[1]));
        Assert.Null(Parent(events[2]));
        Assert.Null(Parent(events[3]));
        Assert.Null(Parent(summary));
        var occurredAt = summary.GetProperty("occurredAt").GetDateTimeOffset();
        var first = events[0].GetProperty("occurredAt").GetDateTimeOffset();
        Assert.True(asParent ? occurredAt <= first : occurredAt >= first);
        var metadata = summary.GetProperty("metadata");
        Assert.Equal("/records", metadata.GetProperty("path").GetString());
        Assert.Equal(200, metadata.GetProperty("status").GetInt32());
        Assert.Equal(4, metadata.GetProperty("events").GetInt32());
        Assert.True(metadata.GetProperty("durationMs").GetInt64() >= 0);
        Assert.False(metadata.TryGetProperty("error", out _));
        Assert.Equal("success", summary.GetProperty("outcome").GetString());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Summary_reports_thrown_exceptions_without_leaking_data_or_changing_exception_identity(bool includeMessage)
    {
        var message = includeMessage ? new string('m', 300) : "private.identifier";
        var exception = new InvalidOperationException(message);
        exception.Data["Code"] = includeMessage ? "invoice.conflict" : message;
        Exception? escaped = null;
        await using var app = await App.StartAsync(
            a => a.MapPost("/", (RequestDelegate)(_ => Task.FromException(exception))),
            requests: o => o.AutoTrack = new RequestAuditOptions { IncludeErrorMessage = includeMessage },
            pipeline: a => a.Use(async (ctx, next) =>
            {
                try
                {
                    await next(ctx);
                }
                catch (Exception error)
                {
                    escaped = error;
                    ctx.Response.StatusCode = 502;
                    await ctx.Response.WriteAsync("handled outside Logbird");
                }
            }));
        using var response = await app.Http.PostAsync("/", null);
        Assert.Equal(HttpStatusCode.BadGateway, response.StatusCode);
        Assert.Same(exception, escaped);
        var e = Assert.Single(await app.FlushedEventsAsync());
        Assert.Equal("failure", e.GetProperty("outcome").GetString());
        var metadata = e.GetProperty("metadata");
        Assert.False(metadata.TryGetProperty("status", out _));
        var summary = metadata.GetProperty("error");
        Assert.Equal("InvalidOperationException", summary.GetProperty("name").GetString());
        Assert.False(summary.TryGetProperty("stack", out _));
        if (includeMessage)
        {
            Assert.Equal("invoice.conflict", summary.GetProperty("code").GetString());
            Assert.Equal(256, summary.GetProperty("message").GetString()!.Length);
        }
        else
        {
            Assert.False(summary.TryGetProperty("code", out _));
            Assert.False(summary.TryGetProperty("message", out _));
            Assert.DoesNotContain(message, e.GetRawText(), StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task Summary_reports_normal_empty_and_HTTP_error_responses()
    {
        await using var app = await App.StartAsync(a =>
        {
            a.MapPost("/unstarted", (RequestDelegate)(_ => Task.CompletedTask));
            a.MapPost("/conflict", (RequestDelegate)(http =>
            {
                http.Response.StatusCode = 409;
                return http.Response.StartAsync();
            }));
        }, requests: o => o.AutoTrack = new RequestAuditOptions());
        using var first = await app.Http.PostAsync("/unstarted", null);
        using var second = await app.Http.PostAsync("/conflict", null);
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, second.StatusCode);
        var events = await app.FlushedEventsAsync();
        Assert.Equal(2, events.Length);
        Assert.Equal("success", events[0].GetProperty("outcome").GetString());
        Assert.Equal("failure", events[1].GetProperty("outcome").GetString());
        Assert.Equal(200, events[0].GetProperty("metadata").GetProperty("status").GetInt32());
        Assert.Equal(409, events[1].GetProperty("metadata").GetProperty("status").GetInt32());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Untracked_skipped_and_throwing_options_preserve_the_handler(bool asParent)
    {
        var warnings = new ConcurrentQueue<Exception>();
        await using var app = await App.StartAsync(a => a.MapMethods("/{path}", ["GET", "POST", "PUT"], (IAuditLog audit, string path) =>
        {
            audit.Record("explicit." + path);
            return Results.Text(path);
        }), requests: o => o.AutoTrack = new RequestAuditOptions
        {
            AsParent = asParent,
            Methods = ["post", "PUT"],
            Skip = ctx => ctx.Request.Path == "/throw" ? throw new InvalidOperationException() : true,
        }, options: o => o.OnError = warnings.Enqueue);
        using var get = await app.Http.GetAsync("/get");
        using var post = await app.Http.PostAsync("/post", null);
        using var skipped = await app.Http.PutAsync("/skip", null);
        using var throwing = await app.Http.PutAsync("/throw", null);
        Assert.Equal("get", await get.Content.ReadAsStringAsync());
        Assert.Equal("post", await post.Content.ReadAsStringAsync());
        Assert.Equal("skip", await skipped.Content.ReadAsStringAsync());
        Assert.Equal("throw", await throwing.Content.ReadAsStringAsync());
        var events = await app.FlushedEventsAsync();
        Assert.Equal(new[] { "explicit.get", "explicit.post", "explicit.skip", "explicit.throw" }, events.Select(e => e.GetProperty("action").GetString()));
        Assert.All(events, e => Assert.Null(Parent(e)));
        Assert.Equal("capture_failed", Assert.IsType<LogbirdEventWarning>(Assert.Single(warnings)).Reason);
    }

    [Theory]
    [InlineData(AuditGeoPreset.None, null, null, null, 0)]
    [InlineData(AuditGeoPreset.Cloudflare, "SA", null, null, 0)]
    [InlineData(AuditGeoPreset.Vercel, "BR", "SP", "S\u00e3o Paulo", 0)]
    public async Task Geo_reads_only_the_opted_in_trusted_preset(AuditGeoPreset preset, string? country, string? region, string? city, int warningCount)
    {
        var warnings = new ConcurrentQueue<Exception>();
        await using var app = await App.StartAsync(a => a.MapGet("/", (IAuditLog audit) => audit.Record("geo.read")),
            requests: o => o.Geo = preset, options: o => o.OnError = warnings.Enqueue);
        using var request = new HttpRequestMessage(HttpMethod.Get, "/");
        request.Headers.Add("CF-IPCountry", "sa");
        request.Headers.Add("X-Vercel-IP-Country", "br");
        request.Headers.Add("X-Vercel-IP-Country-Region", "SP");
        request.Headers.Add("X-Vercel-IP-City", "S%C3%A3o%20Paulo");
        using var response = await app.Http.SendAsync(request);
        response.EnsureSuccessStatusCode();
        var e = Assert.Single(await app.FlushedEventsAsync());
        Assert.Equal(country, Geo(e, "country"));
        Assert.Equal(region, Geo(e, "region"));
        Assert.Equal(city, Geo(e, "city"));
        Assert.Equal(warningCount, warnings.Count);
    }

    [Fact]
    public async Task Invalid_geo_warns_field_by_field_and_explicit_clears_suppress_defaults()
    {
        var warnings = new ConcurrentQueue<Exception>();
        var resolveCount = 0;
        await using var app = await App.StartAsync(a => a.MapGet("/{path}", (string path, IAuditLog audit) =>
        {
            if (path == "resolver")
            {
                audit.Record("geo.resolved");
                audit.Record("geo.own", e => e.Context.Geo = new AuditGeo { Country = "DE", Region = new string('x', 129) });
                audit.Record("geo.cleared", e => e.Context.Geo = null);
                audit.Set(new AuditScope { Context = new AuditScopeContext { Geo = new AuditGeo { Country = "PT", City = new string('x', 129) } } });
                audit.Record("geo.scoped");
                audit.Set(new AuditScope { Context = new AuditScopeContext { Geo = null } });
                audit.Record("geo.scope.clear");
            }
            else
            {
                audit.Record("geo.edge");
            }

            return Results.Text("ok");
        }), requests: o =>
        {
            o.Geo = AuditGeoPreset.Vercel;
            o.ResolveGeo = http => http.Request.Path == "/resolver"
                ? new AuditGeo { Country = ++resolveCount == 1 ? "portugal" : "FR", City = "Porto" } : null;
            o.Defaults = new AuditScope { Context = new AuditScopeContext { Geo = new AuditGeo { Country = "SA" } } };
        }, options: o => o.OnError = warnings.Enqueue);
        using var resolver = await app.Http.GetAsync("/resolver");
        resolver.EnsureSuccessStatusCode();
        foreach (var sentinel in new[] { "XX", "T1", "invalid" })
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, "/edge");
            request.Headers.Add("X-Vercel-IP-Country", sentinel);
            if (sentinel == "invalid")
            {
                request.Headers.Add("X-Vercel-IP-City", "%E0%A4%A");
                request.Headers.Add("X-Vercel-IP-Country-Region", new string('x', 129));
            }

            using var response = await app.Http.SendAsync(request);
            response.EnsureSuccessStatusCode();
        }

        var e = await app.FlushedEventsAsync();
        Assert.Equal(1, resolveCount);
        Assert.Equal("Porto", Geo(e[0], "city"));
        Assert.Null(Geo(e[0], "country"));
        Assert.Equal("DE", Geo(e[1], "country"));
        Assert.Null(Geo(e[1], "region"));
        Assert.False(e[2].GetProperty("context").TryGetProperty("geo", out _));
        Assert.Equal("PT", Geo(e[3], "country"));
        Assert.Null(Geo(e[3], "city"));
        Assert.False(e[4].GetProperty("context").TryGetProperty("geo", out _));
        Assert.All(e.Skip(5), item => Assert.Equal("SA", Geo(item, "country")));
        Assert.Equal(6, warnings.Count);
        Assert.All(warnings, w => Assert.Equal("geo_invalid", Assert.IsType<LogbirdEventWarning>(w).Reason));
    }

    private static string? Parent(JsonElement e) => e.GetProperty("context").TryGetProperty("parentEventId", out var parent) ? parent.GetString() : null;

    private static string? Geo(JsonElement e, string field) => e.GetProperty("context").TryGetProperty("geo", out var geo)
        && geo.TryGetProperty(field, out var value) ? value.GetString() : null;

    [JsonConverter(typeof(ScopedValueConverter))]
    private sealed class ScopedValue(string? text)
    {
        public string? Text { get; set; } = text;
    }

    private sealed class ScopedValueConverter : JsonConverter<ScopedValue>
    {
        public ScopedValueConverter() { }

        public override ScopedValue? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options) => throw new NotSupportedException();

        public override void Write(Utf8JsonWriter writer, ScopedValue value, JsonSerializerOptions options)
            => writer.WriteStringValue(value.Text ?? throw new JsonException());
    }
}
