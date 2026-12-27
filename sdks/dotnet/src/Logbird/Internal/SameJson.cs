using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;

// netstandard2.0 has no span-based overloads for these; the same code builds for every target.
#pragma warning disable CA1846

namespace Logbird.Internal;

/// <summary>Compares two JSON values by content, as the server does for two events with one id.</summary>
internal static class SameJson
{
    public static bool Equal(JsonElement left, JsonElement right)
    {
        if (left.ValueKind != right.ValueKind)
        {
            return false;
        }

        switch (left.ValueKind)
        {
            case JsonValueKind.Object:
                var ours = Members(left);
                var theirs = Members(right);
                return ours.Count == theirs.Count && ours.All(member => theirs.TryGetValue(member.Key, out var other) && Equal(member.Value, other));
            case JsonValueKind.Array:
                return left.GetArrayLength() == right.GetArrayLength()
                    && left.EnumerateArray().Zip(right.EnumerateArray(), Equal).All(same => same);
            case JsonValueKind.Number:
                return Decimal(left.GetRawText()) == Decimal(right.GetRawText());
            case JsonValueKind.String:
                return BatchSender.Text(left) == BatchSender.Text(right);
            default:
                return true;
        }
    }

    private static Dictionary<string, JsonElement> Members(JsonElement element)
    {
        // The last of two members with one name counts, as in JavaScript.
        var members = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var member in element.EnumerateObject())
        {
            members[member.Name] = member.Value;
        }

        return members;
    }

    /// <summary>A number as its significant digits and the power of ten of the last one, so 1.50, 15e-1 and 1.5 are equal.</summary>
    private static (bool Negative, string Digits, long Exponent) Decimal(string number)
    {
        var negative = number[0] == '-';
        var exponentAt = number.IndexOfAny(['e', 'E']);
        var mantissa = number.Substring(negative ? 1 : 0, (exponentAt < 0 ? number.Length : exponentAt) - (negative ? 1 : 0));
        var exponent = 0L;
        if (exponentAt >= 0 && !long.TryParse(number.Substring(exponentAt + 1), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out exponent))
        {
            // Too large for any arithmetic: only the same spelling is the same number.
            return (negative, number, 0);
        }

        var point = mantissa.IndexOf('.');
        if (point >= 0)
        {
            exponent -= mantissa.Length - point - 1;
            mantissa = mantissa.Remove(point, 1);
        }

        var digits = mantissa.TrimStart('0');
        var significant = digits.TrimEnd('0');
        return significant.Length == 0 ? (false, "0", 0) : (negative, significant, exponent + digits.Length - significant.Length);
    }
}
