using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Dynamic;
using System.Linq;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Numerics;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;
using System.Threading.Tasks;
using Microsoft.EntityFrameworkCore.ChangeTracking;

namespace Logbird.Tests
{
    public class ReviewRegressionTests
    {
        [Fact]
        public void Diff_helper_has_an_unambiguous_name() => Assert.NotNull(typeof(AuditEvent).Assembly.GetType("Logbird.AuditChanges"));

        [Fact]
        public void Clr_projection_uses_json_scalar_and_property_metadata()
        {
            var left = new Model(State.Off, "prior", IPAddress.Parse("203.0.113.1"), TimeSpan.FromSeconds(1), BigInteger.Parse("184467440737095516166", System.Globalization.CultureInfo.InvariantCulture));
            var right = new Model(State.On, null, IPAddress.Parse("203.0.113.2"), TimeSpan.FromSeconds(2), BigInteger.Parse("184467440737095516167", System.Globalization.CultureInfo.InvariantCulture));
            var changes = AuditChanges.Between(left, right).ToDictionary(c => c.Field);
            Assert.Equal(new[] { "count", "grace", "ip", "state", "tag" }, changes.Keys.OrderBy(k => k));
            Assert.Equal("On", changes["state"].After!.GetValue<string>());
            Assert.False(changes["tag"].HasAfter);
            Assert.Equal("203.0.113.2", changes["ip"].After!.GetValue<string>());
            Assert.Equal("00:00:02", changes["grace"].After!.GetValue<string>());
            Assert.Equal("184467440737095516167", changes["count"].After!.ToJsonString());
#if NET8_0_OR_GREATER
            var old = new { Due = new DateOnly(2026, 1, 1), Cutoff = new TimeOnly(1, 0), Half = (Half)1, Large = Int128.MaxValue - 1 };
            var now = new { Due = new DateOnly(2026, 1, 2), Cutoff = new TimeOnly(2, 0), Half = (Half)2, Large = Int128.MaxValue };
            var advanced = AuditChanges.Between(old, now).ToDictionary(c => c.Field);
            Assert.Equal("2026-01-02", advanced["due"].After!.GetValue<string>());
            Assert.Equal("02:00:00", advanced["cutoff"].After!.GetValue<string>());
            Assert.Equal(2, advanced["half"].After!.GetValue<int>());
            Assert.Equal(Int128.MaxValue.ToString(System.Globalization.CultureInfo.InvariantCulture), advanced["large"].After!.ToJsonString());
#endif
        }

        [Fact]
        public void Caller_json_options_apply_to_names_and_conditional_omission()
        {
            var property = typeof(ChangesOptions).GetProperty("JsonOptions");
            Assert.NotNull(property);
            var options = new ChangesOptions();
            property.SetValue(options, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull });
            var change = Assert.Single(AuditChanges.Between(new { ZipCode = "old" }, new { ZipCode = (string?)null }, options));
            Assert.Equal("zip_code", change.Field);
            Assert.False(change.HasAfter);
        }

        [Fact]
        public void Typed_jsonvalue_dates_compare_their_instant_and_use_utc()
        {
            var old = new DateTimeOffset(2026, 11, 29, 9, 15, 0, TimeSpan.FromHours(3));
            var utc = old.ToUniversalTime();
            Assert.Empty(AuditChanges.Between(new JsonObject { ["when"] = JsonValue.Create(old) }, new JsonObject { ["when"] = JsonValue.Create(utc) }));
            var changes = AuditChanges.Between(new JsonObject { ["when"] = JsonValue.Create(old) }, new JsonObject { ["when"] = JsonValue.Create(utc.AddSeconds(1)) });
            Assert.Equal("2026-11-29T06:15:01.000Z", Assert.Single(changes).After!.GetValue<string>());
        }

        [Fact]
        public void Equal_markers_are_not_changes_and_literal_markers_remain_values()
        {
            var unreadable = new ThrowingGetter();
            Assert.Empty(AuditChanges.Between(unreadable, unreadable));
            Assert.Empty(AuditChanges.Between(new { Deep = Chain(200) }, new { Deep = Chain(200) }));
            var cycle = new Dictionary<string, object>();
            cycle["self"] = cycle;
            var change = Assert.Single(AuditChanges.Between(cycle, new Dictionary<string, string> { ["self"] = "[Circular]" }));
            Assert.Equal("self", change.Field);
        }

        [Fact]
        public async Task Traversal_budget_warns_without_hiding_later_siblings_or_emitting_excluded_fields()
        {
            var lines = Enumerable.Range(0, 40_000).Select(i => new { X = i, Y = i }).ToArray();
            var limited = AuditChanges.Between(new { Items = lines, Status = "a" }, new { Items = lines, Status = "b" });
            Assert.Equal("status", Assert.Single(limited).Field);
            var left = Enumerable.Range(0, 65_540).ToDictionary(i => "k" + i, _ => 3);
            var right = new Dictionary<string, int>(left) { ["onlyWanted"] = 2 };
            left["onlyWanted"] = 1;
            var selected = AuditChanges.Between(left, right, new ChangesOptions { Only = ["onlyWanted"] });
            Assert.Equal("onlyWanted", Assert.Single(selected).Field);

            using var server = new FakeServer();
            var warnings = new ConcurrentQueue<Exception>();
            await using var client = new LogbirdClient(new LogbirdOptions
            {
                Endpoint = new Uri("https://audit.example.invalid"),
                IngestKey = "lb_ingest_fictional",
                OnError = warnings.Enqueue,
                BeforeSend = e => e,
            }, new HttpClient(server));
            client.Track(new AuditEvent("records.compared") { Changes = limited });
            Assert.True(await client.FlushAsync());
            Assert.Equal("changes_truncated", Assert.IsType<LogbirdEventWarning>(Assert.Single(warnings)).Reason);
        }

        [Fact]
        public void Generic_dictionaries_and_JsonDocument_compare_by_key()
        {
            var left = (IDictionary<string, object?>)new ExpandoObject();
            left["city"] = "old";
            using var right = JsonDocument.Parse("""{"city":"new"}""");
            var change = Assert.Single(AuditChanges.Between(left, right));
            Assert.Equal("city", change.Field);
            Assert.Equal("old", change.Before!.GetValue<string>());
            Assert.Equal("new", change.After!.GetValue<string>());
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public void Extension_data_entries_are_flattened_into_the_parent_JSON_object(bool jsonElements)
        {
            object Dto(string status) => jsonElements
                ? new ElementExtensionData { Extra = new Dictionary<string, JsonElement> { ["status"] = JsonSerializer.SerializeToElement(status) } }
                : new ObjectExtensionData { Extra = new Dictionary<string, object?> { ["status"] = status } };

            var before = Dto("old");
            var after = Dto("new");
            Assert.Equal("""{"status":"old"}""", JsonSerializer.Serialize(before));
            Assert.Equal("""{"status":"new"}""", JsonSerializer.Serialize(after));
            var change = Assert.Single(AuditChanges.Between(before, after, new ChangesOptions { Only = ["status"] }));
            Assert.Equal("status", change.Field);
            Assert.Equal("old", change.Before!.GetValue<string>());
            Assert.Equal("new", change.After!.GetValue<string>());
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public void Empty_only_selection_never_reads_ordinary_or_extension_data_getters(bool includeEmptyPattern)
        {
            var before = new CountedProperties();
            var after = new CountedProperties();
            Assert.Empty(AuditChanges.Between(before, after, new ChangesOptions { Only = includeEmptyPattern ? [""] : [] }));
            Assert.Equal(0, before.ReadCount());
            Assert.Equal(0, after.ReadCount());
        }

        [Fact]
        public void Derived_EF_entities_skip_navigation_with_a_private_base_loader_and_POCOs_still_traverse()
        {
            var before = new InheritedLazyEntity("old");
            var after = new InheritedLazyEntity("new");
            Assert.Equal("city", Assert.Single(AuditChanges.Between(before, after)).Field);
            Assert.Equal(0, before.LoadCount());
            Assert.Equal(0, after.LoadCount());

            var plain = AuditChanges.Between(new { Address = new { City = "old" } }, new { Address = new { City = "new" } });
            Assert.Equal("address.city", Assert.Single(plain).Field);
        }

        [Fact]
        public void Ef_property_snapshots_and_lazy_entities_skip_infrastructure_and_navigation()
        {
            var left = new FakePropertyValues("old");
            var right = new FakePropertyValues("new");
            Assert.Equal("city", Assert.Single(AuditChanges.Between(left, right)).Field);
            var a = new LazyEntity("old");
            var b = new LazyEntity("new");
            Assert.Equal("city", Assert.Single(AuditChanges.Between(a, b)).Field);
            Assert.Equal(0, a.ReadCount());
            Assert.Equal(0, b.ReadCount());
        }

        [Fact]
        public void Only_keeps_pruned_object_slots_and_length_in_whole_arrays()
        {
            var old = JsonNode.Parse("""{"a":[{"x":1},{"y":"old"}]}""");
            var now = JsonNode.Parse("""{"a":[{"x":99},{"y":"new"}]}""");
            var only = new ChangesOptions { Only = ["a.*.y"] };
            var change = Assert.Single(AuditChanges.Between(old, now, only));
            Assert.Equal("""[{},{"y":"old"}]""", change.Before!.ToJsonString());
            Assert.Equal("""[{},{"y":"new"}]""", change.After!.ToJsonString());
            var added = Assert.Single(AuditChanges.Between(JsonNode.Parse("""{"a":[{"x":1}]}"""), JsonNode.Parse("""{"a":[{"x":1},{"x":2}]}"""), only));
            Assert.Equal("[{},{}]", added.After!.ToJsonString());
        }

        private static Dictionary<string, object> Chain(int depth)
        {
            var inner = new Dictionary<string, object> { ["value"] = 1 };
            for (var i = 0; i < depth; i++)
            {
                inner = new Dictionary<string, object> { ["next"] = inner };
            }

            return inner;
        }

        private enum State { Off, On }

        private sealed class ElementExtensionData
        {
            [JsonExtensionData]
            public IDictionary<string, JsonElement>? Extra { get; init; }
        }

        private sealed class ObjectExtensionData
        {
            [JsonExtensionData]
            public IDictionary<string, object?>? Extra { get; init; }
        }

        private sealed class CountedProperties
        {
            private int _reads;

            public int Status => ++_reads;

            [JsonExtensionData]
            public IDictionary<string, object?> Extra => new Dictionary<string, object?> { ["extraStatus"] = ++_reads };

            public int ReadCount() => _reads;
        }

        private abstract class LazyLoaderBase
        {
            private readonly Action<object, string> _lazyLoader;
            private int _loads;

            protected LazyLoaderBase() => _lazyLoader = (_, _) => _loads++;

            protected List<int> LoadOrders()
            {
                _lazyLoader(this, "Orders");
                return [1];
            }

            public int LoadCount() => _loads;
        }

        private sealed class InheritedLazyEntity(string city) : LazyLoaderBase
        {
            public string City { get; } = city;

            public List<int> Orders => LoadOrders();
        }

        private sealed record Model([property: JsonConverter(typeof(JsonStringEnumConverter<State>))] State State,
            [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Tag, IPAddress Ip, TimeSpan Grace, BigInteger Count);

        private sealed class ThrowingGetter
        {
            private readonly int _value;
            public int Value => throw new InvalidOperationException(_value.ToString(System.Globalization.CultureInfo.InvariantCulture));

            public ThrowingGetter() => _value = 1;
        }

        private sealed class FakePropertyValues(string city) : PropertyValues
        {
            public override IReadOnlyList<Property> Properties { get; } = [new Property("City")];

            public override object this[string name] => name == "City" ? city : throw new ArgumentOutOfRangeException(nameof(name));
        }

        private sealed class LazyEntity(string city)
        {
            private int _reads;
            public string City { get; } = city;
            public Action<object, string>? LazyLoader => Read<Action<object, string>>();
            public List<int> Orders => Read<List<int>>();
            public Type EntityType => Read<Type>();
            public Stream Binary => Read<Stream>();
            public int ReadCount() => _reads;

            private T Read<T>()
            {
                _reads++;
                throw new InvalidOperationException();
            }
        }
    }
}

namespace Microsoft.EntityFrameworkCore.ChangeTracking
{
    // Model the public EF surface without adding EF as a dependency of the multi-target SDK tests.
    internal abstract class PropertyValues
    {
        public abstract IReadOnlyList<Property> Properties { get; }
        public abstract object this[string name] { get; }
    }

    internal sealed record Property(string Name);
}
