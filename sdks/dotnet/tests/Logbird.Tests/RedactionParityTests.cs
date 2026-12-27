using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace Logbird.Tests;

/// <summary>
/// Redaction parity with the TypeScript SDK: Fixtures/redaction-parity.json is run by packages/sdk/src/redact.test.ts
/// too, and both SDKs must produce exactly the expected event for every case.
/// </summary>
public class RedactionParityTests
{
    private static JsonNode Fixture()
        => JsonNode.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", "redaction-parity.json"), Encoding.UTF8))!;

    private static JsonArray Cases() => Fixture()["cases"]!.AsArray();

    public static IEnumerable<object[]> Names() => Cases().Select(c => new object[] { (string)c!["name"]! });

    private static RedactionOptions Options(JsonNode parityCase)
    {
        var keys = (string?)parityCase["keys"];
        var changeFields = (string?)parityCase["changeFields"];
        var regexOptions = RegexOptions.CultureInvariant;
        if ((bool?)parityCase["ignoreCase"] == true)
        {
            regexOptions |= RegexOptions.IgnoreCase;
        }

        var options = new RedactionOptions
        {
            Keys = keys is null ? Redactor.DefaultSecretKeys : new Regex(keys, regexOptions),
            ChangeFields = changeFields is null ? null : new Regex(changeFields, regexOptions),
            Replacement = (string?)parityCase["replacement"] ?? Redactor.DefaultReplacement,
        };
        if (parityCase["addKeys"] is JsonArray added)
        {
            options.AddKeys(added.Select(key => (string)key!).ToArray());
        }

        if (parityCase["paths"] is JsonArray paths)
        {
            options.AddPaths(paths.Select(path => (string)path!).ToArray());
        }

        if (parityCase["keepPaths"] is JsonArray kept)
        {
            options.KeepPaths(kept.Select(path => (string)path!).ToArray());
        }

        options.ScanValues = (bool?)(parityCase["values"] as JsonValue) != false;
        if (parityCase["values"] is JsonObject values)
        {
            if ((bool?)(values["builtins"] as JsonValue) == false)
            {
                options.DisableValueDetectors(options.BuiltInValueDetectors);
            }
            else if (values["builtins"] is JsonObject builtins)
            {
                foreach (var entry in builtins)
                {
                    Assert.True(Enum.TryParse<ValueDetectors>(entry.Key, ignoreCase: true, out var detector));
                    if ((bool)entry.Value!) options.EnableValueDetectors(detector);
                    else options.DisableValueDetectors(detector);
                }
            }

            if (values["patterns"] is JsonArray patterns)
            {
                foreach (var pattern in patterns)
                {
                    options.AddValuePattern(new Regex((string)pattern!["pattern"]!, regexOptions), (string?)pattern["replacement"]);
                }
            }
        }

        return options;
    }

    [Theory]
    [MemberData(nameof(Names))]
    public void Matches_the_shared_fixture(string name)
    {
        var parityCase = Cases().Single(c => (string)c!["name"]! == name)!;
        var redactor = (bool?)parityCase["constructorScanValues"] is { } scanValues
            ? new Redactor(null, null, null, scanValues)
            : Options(parityCase).CreateRedactor()!;
        var input = parityCase["input"]!.AsObject();
        if (parityCase["syntheticKeyParts"] is JsonArray keys)
        {
            input["metadata"]!["note"] = string.Join(" ", keys.Select(parts =>
            {
                var prefix = (string)parts![0]!;
                var repeat = (int)parts[1]!;
                var fill = (string)parts[2]!;
                return "(" + prefix + string.Concat(Enumerable.Repeat(fill, repeat)) + ")";
            }));
        }

        var original = input.ToJsonString();

        var result = redactor.Redact(input);

        var expected = parityCase["expectedDotnet"] ?? parityCase["expected"];
        Assert.True(JsonNode.DeepEquals(expected, result), name + ": " + result.ToJsonString());
        if ((bool?)parityCase["valueParity"] == true)
        {
            var json = new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
            Assert.Equal(expected!.ToJsonString(json), result.ToJsonString(json));
        }
        Assert.Equal(original, input.ToJsonString());
    }

    [Fact]
    public void Refuses_the_same_malformed_identifier_containers_as_typescript()
    {
        foreach (var test in Fixture()["invalidIdentifiers"]!.AsArray())
        {
            var input = test!["input"]!.AsObject();
            var original = input.ToJsonString();
            var redactor = new RedactionOptions().AddPaths((string)test["path"]!).CreateRedactor()!;
            var error = Assert.Throws<ArgumentException>(() => redactor.Redact(input));
            Assert.Equal("An identifier must serialize to a scalar.", error.Message);
            Assert.Equal(original, input.ToJsonString());
        }
    }

    public static IEnumerable<object[]> ClientCases() => Cases()
        .Where(c => c!["addKeys"] is not null && c["paths"] is null && c["keepPaths"] is null)
        .Select(c => new object[] { (string)c!["name"]! });

    [Fact]
    public void Preserves_all_402_ordinary_audit_strings_with_default_scanning_or_exact_PII_exemptions()
    {
        var input = new JsonObject { ["id"] = "fixture", ["action"] = "booking.updated", ["metadata"] = Fixture()["ordinaryAuditValues"]!.DeepClone() };
        var baseline = new RedactionOptions { ScanValues = false }.CreateRedactor()!.Redact(input).ToJsonString();
        Assert.Equal(baseline, new Redactor().Redact(input).ToJsonString());
        var options = new RedactionOptions().EnableValueDetectors(ValueDetectors.Pii)
            .KeepPaths("metadata.phoneId.*", "metadata.version.*");
        Assert.Equal(baseline, options.CreateRedactor()!.Redact(input).ToJsonString());
    }

    [Fact]
    public void Bounds_string_scanning_and_completes_long_near_misses()
    {
        var redactor = new RedactionOptions().EnableValueDetectors(ValueDetectors.Pii).CreateRedactor()!;
        const string secret = "Authorization: Bearer fictional-token";
        var atLimit = secret.PadRight(65_536, 'x');
        var overLimit = (secret + " ").PadRight(65_537, 'x');
        var result = redactor.Redact(new JsonObject { ["atLimit"] = atLimit, ["overLimit"] = overLimit, ["password"] = overLimit });
        Assert.Equal("Authorization: Bearer [redacted]", (string?)result["atLimit"]);
        Assert.Equal(overLimit, (string?)result["overLimit"]);
        Assert.Equal("[redacted]", (string?)result["password"]);

        var nearMisses = new[]
        {
            new string('a', 65_536),
            string.Concat(Enumerable.Repeat("1 ", 32_768)),
            string.Concat(Enumerable.Repeat("4 ", 32_768)),
            "Authorization:".PadRight(65_536, ' '),
            "eyJ" + new string('a', 32_000) + "." + new string('b', 32_000) + ".",
            string.Concat(Enumerable.Repeat("-----BEGIN RSA PRIVATE KEY-----\n", 2_000)),
        };
        foreach (var value in nearMisses)
        {
            Assert.Equal(value, (string?)redactor.Redact(new JsonObject { ["note"] = value })["note"]);
        }
    }

    [Fact]
    public async Task Scans_values_before_serializing_the_wire_event()
    {
        using var server = new FakeServer();
        using var transport = new HttpClient(server);
        await using var client = new LogbirdClient(new LogbirdOptions
        {
            Endpoint = new Uri("https://logbird.example.invalid"),
            IngestKey = "fictional",
            Redaction = new RedactionOptions().AddValuePattern(new Regex("CASE-[0-9]{3}")),
        }, transport);
        client.Track(new AuditEvent("fictional") { Metadata = new JsonObject { ["note"] = "Authorization: Bearer fictional-token, ref CASE-123" } });
        Assert.True(await client.FlushAsync());
        var sent = JsonNode.Parse(Assert.Single(Assert.Single(server.Requests).RawEvents))!;
        Assert.Equal("Authorization: Bearer [redacted], ref [redacted]", (string?)sent["metadata"]!["note"]);
    }

    [Theory]
    [MemberData(nameof(ClientCases))]
    public async Task Client_configuration_matches_the_typescript_wire_event(string name)
    {
        var parityCase = Cases().Single(c => (string)c!["name"]! == name)!;
        var input = parityCase["input"]!;
        var evt = new AuditEvent((string)input["action"]!)
        {
            Id = (string)input["id"]!,
            Metadata = input["metadata"]!.AsObject(),
            Context = new AuditContext(),
        };
        foreach (var item in input["changes"]!.AsArray())
        {
            var change = item!.AsObject();
            var field = (string)change["field"]!;
            evt.Changes.Add(change.ContainsKey("before")
                ? change.ContainsKey("after") ? new AuditChange(field, change["before"], change["after"]) : AuditChange.Removed(field, change["before"])
                : AuditChange.Set(field, change["after"]));
        }

        using var server = new FakeServer();
        using var transport = new HttpClient(server);
        await using var client = new LogbirdClient(new LogbirdOptions
        {
            Endpoint = new Uri("https://logbird.example.invalid"),
            IngestKey = "fictional",
            Redaction = Options(parityCase),
        }, transport);
        client.Track(evt);
        Assert.True(await client.FlushAsync());
        var result = JsonNode.Parse(Assert.Single(Assert.Single(server.Requests).RawEvents))!.AsObject();
        Assert.True(result.Remove("occurredAt"));
        Assert.True(JsonNode.DeepEquals(parityCase["expected"], result), name + ": " + result.ToJsonString());
    }

    [Fact]
    public void Lists_the_same_identifier_fields_as_the_typescript_sdk()
        => Assert.Equal(
            ["actor.type", "actor.id", "impersonator.id", "executor.type", "executor.id", "executor.jobId", "executor.attempt", "tenant.id", "targets[].type", "targets[].id",
             "changes[].record.type", "changes[].record.id", "changes[].record.version", "changes[].commit.state", "changes[].commit.id"],
            Redactor.IdentifierFields);

    private static bool Redacts(RedactionOptions options, string key) => options.CreateRedactor()!.IsKey(key);

    [Fact]
    public void AddKeys_ignores_ascii_case_only_and_escapes_every_character()
    {
        var options = new RedactionOptions().AddKeys("email", "a.b", "tab\there");
        Assert.True(Redacts(options, "EMAIL"));
        Assert.True(Redacts(options, "workEmail"));
        Assert.False(Redacts(options, "\u0435mail"));
        Assert.True(Redacts(options, "A.B"));
        Assert.False(Redacts(options, "axb"));
        Assert.True(Redacts(options, "TAB\tHERE"));
        Assert.False(Redacts(options, "tabthere"));
        Assert.True(Redacts(options, "password"));
        Assert.Equal(["email", "a.b", "tab\there"], options.AddedKeys);

        // A name with a letter that has a look-alike: the look-alike is not taken for it.
        var kelvin = new RedactionOptions { Keys = new Regex("^$") }.AddKeys("key");
        Assert.True(Redacts(kelvin, "KEY"));
        Assert.False(Redacts(kelvin, "\u212Aey"));
    }

    [Theory]
    [InlineData("secret", RegexOptions.IgnoreCase, "SECRET")]
    [InlineData("(?-x)^token$", RegexOptions.IgnorePatternWhitespace, "token")]
    [InlineData("(?x)token # a trailing comment", RegexOptions.None, "token")]
    [InlineData("token # a trailing comment", RegexOptions.IgnorePatternWhitespace, "token")]
    [InlineData("secret", RegexOptions.ECMAScript, "secret")]
    public void Added_names_and_the_current_pattern_never_change_each_other(string pattern, RegexOptions regexOptions, string protectedKey)
    {
        // The names are matched apart from Keys, which is left as it is: neither its options, an inline option nor a
        // trailing comment changes them, and they do not change what it matches.
        var keys = new Regex(pattern, regexOptions);
        var options = new RedactionOptions { Keys = keys }.AddKeys("\u00E9tat", "email", "two words");

        Assert.Same(keys, options.Keys);
        Assert.True(Redacts(options, protectedKey));
        Assert.True(Redacts(options, "\u00E9tat"));
        Assert.False(Redacts(options, "\u00C9tat"));
        Assert.True(Redacts(options, "workEmail"));
        Assert.True(Redacts(options, "two words"));
        Assert.False(Redacts(options, "twowords"));
    }

    [Fact]
    public void Added_names_survive_replacing_the_pattern_and_count_for_change_fields_by_default()
    {
        var options = new RedactionOptions().AddKeys("iban");
        options.Keys = new Regex("^never$");
        Assert.True(Redacts(options, "iban"));

        var result = options.CreateRedactor()!.Redact(JsonNode.Parse("""
            { "id": "e", "action": "a", "changes": [{ "field": "iban", "before": "x", "after": "y" }] }
            """)!.AsObject());
        Assert.Equal("[redacted]", (string?)result["changes"]![0]!["after"]);

        options.ChangeFields = new Regex("^phone$");
        var own = options.CreateRedactor()!.Redact(JsonNode.Parse("""
            { "id": "e", "action": "a", "changes": [{ "field": "iban", "before": "x", "after": "y" }] }
            """)!.AsObject());
        Assert.Equal("y", (string?)own["changes"]![0]!["after"]);
    }
}
