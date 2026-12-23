using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using Logbird.Delivery;

namespace Logbird.Internal;

/// <summary>
/// Reads what one ingest answer establishes for each event of one request. The same rules as the TypeScript SDK's
/// <c>acknowledge()</c> (packages/sdk/src/acknowledgement.ts): only an answer that names an event settles it, and an
/// answer that contradicts itself delivers nothing.
/// </summary>
internal static class Acknowledgement
{
    /// <summary>The server stopped checking before it reached this event, so the code says nothing about the event.</summary>
    private const string Unverified = "unverified_after_parse_failure";

    /// <param name="answer">The <c>202</c> body, or the <c>error.details</c> of a <c>503</c>.</param>
    /// <param name="wireIds">The ids sent, by position.</param>
    /// <param name="partial">Whether the answer is a <c>503</c>, which must also say which positions remain.</param>
    public static DeliveryOutcome[] Read(JsonElement answer, IReadOnlyList<string> wireIds, bool partial)
    {
        var outcomes = Enumerable.Repeat(DeliveryOutcome.Unsettled, wireIds.Count).ToArray();
        if (answer.ValueKind != JsonValueKind.Object || !TryArray(answer, "rejected", out var rejections))
        {
            return outcomes;
        }

        var rejected = new HashSet<long>();
        var complete = true;
        foreach (var rejection in rejections.EnumerateArray())
        {
            if (!TryIndex(rejection, wireIds.Count, out var index) || !TryText(rejection, "reason", out _) || !rejected.Add(index))
            {
                complete = false;
                continue;
            }

            var code = TryText(rejection, "code", out var text) ? BatchSender.SafeCode(text) : BatchSender.OtherCode;
            if (code != Unverified)
            {
                outcomes[index] = DeliveryOutcome.Rejected(code == BatchSender.OtherCode ? null : code);
            }
        }

        if (!complete || Delivered(answer, wireIds, rejected, partial) is not { } delivered)
        {
            return outcomes;
        }

        var warnings = Warnings(answer);
        foreach (var index in delivered)
        {
            outcomes[index] = DeliveryOutcome.Delivered(warnings.TryGetValue(index, out var codes) ? codes : []);
        }

        return outcomes;
    }

    /// <summary>The positions the answer stored, or null when it is incomplete or contradicts itself.</summary>
    private static List<int>? Delivered(JsonElement answer, IReadOnlyList<string> wireIds, HashSet<long> rejected, bool partial)
    {
        if (!TryArray(answer, "ids", out var ids)
            || !answer.TryGetProperty("accepted", out var accepted) || !BatchSender.TryGetInteger(accepted, out var count) || count != ids.GetArrayLength()
            || (partial && !TryArray(answer, "warnings", out _)))
        {
            return null;
        }

        var unresolved = new HashSet<long>();
        if (partial && !ReadUnresolved(answer, wireIds, rejected, unresolved))
        {
            return null;
        }

        if (partial && count + rejected.Count + unresolved.Count != wireIds.Count)
        {
            return null;
        }

        // Positions still open for each id, and how many of them the answer credits.
        var open = Enumerable.Range(0, wireIds.Count).Where(index => !rejected.Contains(index) && !unresolved.Contains(index)).ToLookup(index => wireIds[index], StringComparer.Ordinal);
        var credits = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var id in ids.EnumerateArray())
        {
            if (id.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            var text = BatchSender.Text(id);
            credits[text] = credits.TryGetValue(text, out var times) ? times + 1 : 1;
        }

        var delivered = new List<int>();
        foreach (var credit in credits)
        {
            var positions = open[credit.Key].ToList();
            if (credit.Value > positions.Count)
            {
                return null;
            }

            // Fewer receipts than events with this id: do not guess which one was stored.
            if (credit.Value == positions.Count)
            {
                delivered.AddRange(positions);
            }
        }

        return delivered;
    }

    private static bool ReadUnresolved(JsonElement answer, IReadOnlyList<string> wireIds, HashSet<long> rejected, HashSet<long> unresolved)
    {
        if (!TryArray(answer, "indices", out var indices) || !TryArray(answer, "eventIds", out var eventIds) || indices.GetArrayLength() != eventIds.GetArrayLength())
        {
            return false;
        }

        foreach (var (element, eventId) in indices.EnumerateArray().Zip(eventIds.EnumerateArray(), (index, id) => (index, id)))
        {
            if (!BatchSender.TryGetInteger(element, out var index) || index < 0 || index >= wireIds.Count
                || eventId.ValueKind != JsonValueKind.String || BatchSender.Text(eventId) != wireIds[(int)index]
                || rejected.Contains(index) || !unresolved.Add(index))
            {
                return false;
            }
        }

        return true;
    }

    private static Dictionary<int, List<string>> Warnings(JsonElement answer)
    {
        var warnings = new Dictionary<int, List<string>>();
        if (!TryArray(answer, "warnings", out var entries))
        {
            return warnings;
        }

        foreach (var entry in entries.EnumerateArray())
        {
            if (!TryIndex(entry, int.MaxValue, out var index) || !TryText(entry, "reason", out _))
            {
                continue;
            }

            if (!warnings.TryGetValue(index, out var codes))
            {
                warnings[index] = codes = [];
            }

            codes.Add(TryText(entry, "code", out var code) && IsPlainCode(code) ? code : DeliveryOutcome.Adjusted);
        }

        return warnings;
    }

    private static bool IsPlainCode(string code)
        => code.Length is > 0 and <= 64 && code[0] is >= 'a' and <= 'z' && code.All(c => c is (>= 'a' and <= 'z') or (>= '0' and <= '9') or '_');

    private static bool TryArray(JsonElement element, string name, out JsonElement array)
        => element.TryGetProperty(name, out array) && array.ValueKind == JsonValueKind.Array;

    private static bool TryIndex(JsonElement entry, int count, out int index)
    {
        index = 0;
        if (entry.ValueKind != JsonValueKind.Object || !entry.TryGetProperty("index", out var element)
            || !BatchSender.TryGetInteger(element, out var value) || value < 0 || value >= count)
        {
            return false;
        }

        index = (int)value;
        return true;
    }

    private static bool TryText(JsonElement entry, string name, out string text)
    {
        var found = entry.TryGetProperty(name, out var element) && element.ValueKind == JsonValueKind.String;
        text = found ? BatchSender.Text(element) : string.Empty;
        return found;
    }
}
