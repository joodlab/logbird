using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Threading.Tasks;

namespace Logbird.Tests;

public class EnrichmentTests
{
    [Theory]
    [InlineData("[]", "[{\"y\":1}]", "[]", "[{\"y\":1}]")]
    [InlineData("[1]", "[1,2]", "[null]", "[null,null]")]
    public void Only_keeps_whole_array_shape(string before, string after, string expectedBefore, string expectedAfter)
    {
        var change = Assert.Single(AuditChanges.Between(
            new JsonObject { ["a"] = JsonNode.Parse(before) }, new JsonObject { ["a"] = JsonNode.Parse(after) },
            new ChangesOptions { Only = ["a.*.y"] }));
        Assert.True(change.HasBefore && change.HasAfter);
        Assert.Equal(expectedBefore, change.Before!.ToJsonString());
        Assert.Equal(expectedAfter, change.After!.ToJsonString());
    }

    [Fact]
    public async Task Only_warns_without_emitting_an_unselected_exhausted_subtree()
    {
        var bag = Enumerable.Range(0, 65_540).ToDictionary(i => "k" + i, _ => new { X = 1 });
        var changes = AuditChanges.Between(new { Bag = new { }, Keep = 1 }, new { Bag = bag, Keep = 2 },
            new ChangesOptions { Only = ["bag.*.wanted", "keep"] });
        Assert.Equal("keep", Assert.Single(changes).Field);
        var errors = new ConcurrentQueue<Exception>();
        using var server = new FakeServer();
        await using var client = NewClient(server, errors, _ => { });
        client.Track(new AuditEvent("bag.updated") { Changes = changes });
        Assert.True(await client.FlushAsync());
        Assert.Equal("changes_truncated", Assert.IsType<LogbirdEventWarning>(Assert.Single(errors)).Reason);
    }

    [Fact]
    public void Integer_keys_are_ordered_before_other_keys_on_each_side_before_the_cap()
    {
        var changes = AuditChanges.Between(JsonNode.Parse("""{"z":0,"01":1,"10":2,"2":3}"""),
            JsonNode.Parse("""{"4294967295":4,"4294967294":5,"0":6}"""), new ChangesOptions { Limit = 6 });
        Assert.Equal(new[] { "2", "10", "z", "01", "0", "4294967294" }, changes.Select(c => c.Field));
    }

    [Fact]
    public void A_required_target_declaration_owns_its_additional_target_types()
    {
        var rest = new[] { "guest" };
        var definition = new AuditActionDefinition("room.booked", "room", rest);
        rest[0] = "changed";
        Assert.Equal(new[] { "room", "guest" }, definition.Targets);
    }

    [Fact]
    public void Lists_differing_fields_as_dot_paths_and_compares_arrays_whole_or_by_index()
    {
        var before = new { Address = new { City = "Riyadh" }, Lines = new[] { new { Price = 12 } } };
        var after = new { Address = new { City = "Jeddah" }, Lines = new[] { new { Price = 15 } } };
        var whole = AuditChanges.Between(before, after);
        Assert.Equal(new[] { "address.city", "lines" }, whole.Select(c => c.Field));
        Assert.Equal(15, whole[1].After![0]!["price"]!.GetValue<int>());
        Assert.Equal(new[] { "address.city", "lines.0.price" },
            AuditChanges.Between(before, after, new ChangesOptions { ArraysByIndex = true }).Select(c => c.Field));
    }

    [Fact]
    public void Applies_ignore_and_only_inside_arrays_and_values_recorded_whole_at_max_depth()
    {
        var before = new { UpdatedAt = 1, Receipt = new { Inner = new { Etag = "old", Price = 10, Secret = "old" } },
            Lines = new[] { new { InternalNote = "old", Quantity = 1 } } };
        var after = new { UpdatedAt = 2, Receipt = new { Inner = new { Etag = "new", Price = 20, Secret = "new" } },
            Lines = new[] { new { InternalNote = "new", Quantity = 2 } } };
        var changes = AuditChanges.Between(before, after, new ChangesOptions
        {
            MaxDepth = 1,
            Ignore = ["*At", "**.etag", "lines.*.internalNote"],
            Only = ["receipt.**.price", "receipt.inner.etag", "lines.**"],
        });
        Assert.Equal(new[] { "receipt", "lines" }, changes.Select(c => c.Field));
        Assert.Equal("""{"inner":{"price":20}}""", changes[0].After!.ToJsonString());
        Assert.Equal("""[{"quantity":2}]""", changes[1].After!.ToJsonString());

        var unchanged = new { Lines = new[] { new { InternalNote = "new", Quantity = 1 } } };
        Assert.Empty(AuditChanges.Between(new { before.Lines }, unchanged, new ChangesOptions { Ignore = ["lines.*.internalNote"] }));
        Assert.Empty(AuditChanges.Between(before, after, new ChangesOptions { Only = [] }));
        Assert.Empty(AuditChanges.Between(JsonNode.Parse("[1]"), JsonNode.Parse("[1,2]"),
            new ChangesOptions { ArraysByIndex = true, Only = ["0"] }));
    }

    [Fact]
    public void A_reused_reference_pair_never_hides_a_later_real_change()
    {
        var left = new { Stable = 1, Price = 10 };
        var right = new { Stable = 1, Price = 20 };
        var changes = AuditChanges.Between(new { One = left, Two = left }, new { One = right, Two = right },
            new ChangesOptions { Only = ["one.stable", "two.price"], MaxDepth = 1 });
        var change = Assert.Single(changes);
        Assert.Equal("two", change.Field);
        Assert.Equal("""{"price":20}""", change.After!.ToJsonString());
    }

    [Fact]
    public void Records_added_and_removed_empty_containers_and_explicit_nulls()
    {
        var additions = AuditChanges.Between(42, new { Empty = new JsonObject(), Array = new JsonArray(), Null = (string?)null },
            new ChangesOptions { ArraysByIndex = true });
        Assert.Equal(new[] { "empty", "array", "null" }, additions.Select(c => c.Field));
        Assert.All(additions, c => { Assert.False(c.HasBefore); Assert.True(c.HasAfter); });
        Assert.Null(additions[2].After);
        Assert.Equal("{}", additions[0].After!.ToJsonString());
        Assert.Equal("[]", additions[1].After!.ToJsonString());
        var removal = Assert.Single(AuditChanges.Between(new { Empty = new JsonObject() }, null));
        Assert.True(removal.HasBefore);
        Assert.False(removal.HasAfter);
        var rootArray = AuditChanges.Between(JsonNode.Parse("[1,2]"), JsonNode.Parse("[1,3]"));
        Assert.Equal("1", Assert.Single(rootArray).Field);
    }

    [Fact]
    public void Compares_records_dates_exact_decimals_enums_and_declared_json_converters()
    {
        var utc = new DateTime(2026, 11, 29, 3, 4, 5, DateTimeKind.Utc);
        var offset = new DateTimeOffset(utc).ToOffset(TimeSpan.FromHours(3));
        Assert.Empty(AuditChanges.Between(new { Date = utc }, new { Date = offset }));
        var changes = AuditChanges.Between(new Bill(utc, 9007199254740992.11m, Status.Draft, new Code("old")),
            new Bill(utc.AddMilliseconds(1), 9007199254740992.12m, Status.Sent, new Code("new")));
        Assert.Equal(new[] { "date", "amount", "status", "external" }, changes.Select(c => c.Field));
        Assert.Equal("2026-11-29T03:04:05.001Z", changes[0].After!.GetValue<string>());
        Assert.Equal(9007199254740992.12m, changes[1].After!.GetValue<decimal>());
        Assert.Equal((int)Status.Sent, changes[2].After!.GetValue<int>());
        Assert.Equal("new", changes[3].After!.GetValue<string>());
        Assert.Empty(AuditChanges.Between(new { Number = double.NaN }, new { Number = (double?)null }));
    }

    [Fact]
    public void Snapshots_dictionaries_JsonElements_and_JsonNodes()
    {
        using var before = JsonDocument.Parse("""{"node":{"items":[1,2]},"same":2}""");
        var items = new JsonArray(1, 3);
        var after = new Dictionary<string, object?> { ["node"] = new JsonObject { ["items"] = items }, ["same"] = 2 };
        var changes = AuditChanges.Between(before.RootElement, after);
        before.Dispose();
        items[1] = 99;
        var change = Assert.Single(changes);
        Assert.Equal("node.items", change.Field);
        Assert.Equal("""[1,2]""", change.Before!.ToJsonString());
        Assert.Equal("""[1,3]""", change.After!.ToJsonString());

        using var first = JsonDocument.Parse("""{"x":1.25}""");
        using var second = JsonDocument.Parse("""{"x":2.50}""");
        Assert.Equal(2.50m, Assert.Single(AuditChanges.Between(first.RootElement, second.RootElement)).After!.GetValue<decimal>());
    }

    [Fact]
    public void Never_reads_an_ignored_or_unselected_getter_and_records_unreadable_values()
    {
        var value = new Unreadable();
        Assert.Equal("ok", Assert.Single(AuditChanges.Between(null, value, new ChangesOptions { Ignore = ["ignored"], Only = ["ignored", "ok"] })).Field);
        Assert.Equal(0, value.Reads);
        var change = Assert.Single(AuditChanges.Between(null, value, new ChangesOptions { Only = ["ignored"] }));
        Assert.Equal("[Unreadable]", change.After!.GetValue<string>());
        Assert.Equal(1, value.Reads);
    }

    [Fact]
    public void Cycles_and_very_deep_input_are_distinct_and_bounded()
    {
        var cycle = new Dictionary<string, object>();
        cycle["self"] = cycle;
        var circular = Assert.Single(AuditChanges.Between(new { Node = new { } }, new { Node = cycle }));
        Assert.Equal("[Circular]", circular.After!.GetValue<string>());

        var deep = Assert.Single(AuditChanges.Between(new { Deep = Chain(80, 1) }, new { Deep = Chain(80, 2) }));
        Assert.Contains("[Truncated]", deep.After!.ToJsonString());
        Assert.DoesNotContain("[Circular]", deep.After!.ToJsonString());
        Assert.Empty(AuditChanges.Between(new { Deep = Chain(80, 1) }, new { Deep = Chain(80, 1) }));
        Assert.Empty(AuditChanges.Between(new { Deep = Chain(20_000, 1) }, new { Deep = Chain(20_000, 2) }));
    }

    [Theory]
    [InlineData(256)]
    [InlineData(0)]
    public async Task Caps_changes_and_warns_through_the_existing_callback_after_a_copy(int limit)
    {
        var changed = Enumerable.Range(0, 300).ToDictionary(i => "field" + i, i => i);
        var cut = AuditChanges.Between(null, changed, new ChangesOptions { Limit = limit });
        Assert.Equal(limit, cut.Count);
        var warnings = new ConcurrentQueue<Exception>();
        using var server = new FakeServer();
        await using var client = NewClient(server, warnings, options => options.BeforeSend = e => e);
        client.Track(new AuditEvent("invoice.updated") { Changes = cut });
        Assert.True(await client.FlushAsync());
        var warning = Assert.IsType<LogbirdEventWarning>(Assert.Single(warnings));
        Assert.Equal("changes_truncated", warning.Reason);
        Assert.Equal(limit, Assert.Single(Assert.Single(server.Requests).Events).GetProperty("changes").GetArrayLength());
    }

    [Fact]
    public async Task A_combined_list_keeps_the_warning_of_a_cut_comparison()
    {
        var changed = Enumerable.Range(0, 5).ToDictionary(i => "field" + i, i => i);
        var cut = AuditChanges.Between(null, changed, new ChangesOptions { Limit = 2, Record = new ChangeRecord("room", "12") });
        var whole = AuditChanges.Between(new { Rate = 90 }, new { Rate = 95 }, new ChangesOptions { Record = new ChangeRecord("room", "14") });
        var warnings = new ConcurrentQueue<Exception>();
        using var server = new FakeServer();
        await using var client = NewClient(server, warnings, options => options.BeforeSend = e => e);
        client.Track(new AuditEvent("rooms.updated") { Changes = [.. whole, .. cut.Select(c => c.AttributedTo(c.Record))] });
        client.Track(new AuditEvent("rooms.updated") { Changes = [.. whole, .. whole] });
        Assert.True(await client.FlushAsync());
        Assert.Equal("changes_truncated", Assert.IsType<LogbirdEventWarning>(Assert.Single(warnings)).Reason);
    }

    [Fact]
    public async Task Catalogue_is_an_owned_copy_and_warns_without_filtering_events()
    {
        const string InvoiceUpdated = "invoice.updated";
        var required = new[] { "invoice" };
        var optional = new[] { "customer" };
        var catalogue = AuditActions.Define(new AuditActionDefinition(InvoiceUpdated) { Targets = required, OptionalTargets = optional, Changes = true },
            new AuditActionDefinition("auth.started"));
        required[0] = "later";
        optional[0] = "later";
        Assert.Equal(new[] { "auth.started", InvoiceUpdated }, catalogue.Definitions.Select(d => d.Action));
        Assert.Equal("invoice", Assert.Single(catalogue.Definitions[1].Targets!));
        Assert.Equal("customer", Assert.Single(catalogue.Definitions[1].OptionalTargets!));
        Assert.Throws<ArgumentException>(() => AuditActions.Define(new AuditActionDefinition(InvoiceUpdated) { Targets = [] }));

        var warnings = new ConcurrentQueue<Exception>();
        using var server = new FakeServer();
        await using var client = NewClient(server, warnings, options => options.Actions = catalogue);
        client.Track(new AuditEvent("invoice.unknown"));
        client.Track(new AuditEvent(InvoiceUpdated).Target("room", "fictional"));
        client.Track(new AuditEvent(InvoiceUpdated).Target("invoice", "inv-7").Target("customer", "cus-1").Change("state", "open", "paid"));
        Assert.True(await client.FlushAsync());
        Assert.Equal(new[] { "action_unknown", "action_targets_missing", "action_targets_unexpected", "action_changes_missing" },
            warnings.Cast<LogbirdEventWarning>().Select(w => w.Reason));
        Assert.Equal(3, server.Requests.SelectMany(r => r.Events).Count());
    }

    private static LogbirdClient NewClient(FakeServer server, ConcurrentQueue<Exception> warnings, Action<LogbirdOptions> configure)
    {
        var options = new LogbirdOptions
        {
            Endpoint = new Uri("https://audit.example.invalid"),
            IngestKey = "lb_ingest_fictional",
            FlushInterval = TimeSpan.FromHours(1),
            OnError = warnings.Enqueue,
        };
        configure(options);
        return new LogbirdClient(options, new HttpClient(server));
    }

    private static Dictionary<string, object> Chain(int depth, int leaf)
    {
        var node = new Dictionary<string, object> { ["leaf"] = leaf };
        for (var i = 0; i < depth; i++)
        {
            node = new Dictionary<string, object> { ["next"] = node };
        }

        return node;
    }

    private sealed class Unreadable
    {
        [JsonIgnore]
        public int Reads { get; private set; }

        public int Ignored
        {
            get
            {
                Reads++;
                throw new InvalidOperationException();
            }
        }

        public int Ok { get; } = 42;
    }

    private enum Status { Draft, Sent }

    private sealed record Bill(DateTime Date, decimal Amount, Status Status, [property: JsonPropertyName("external")] Code Code);

    [JsonConverter(typeof(CodeConverter))]
    private sealed record Code(string Value);

    private sealed class CodeConverter : JsonConverter<Code>
    {
        public CodeConverter() { }

        public override Code? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options) => throw new NotSupportedException();

        public override void Write(Utf8JsonWriter writer, Code value, JsonSerializerOptions options) => writer.WriteStringValue(value.Value);
    }
}
