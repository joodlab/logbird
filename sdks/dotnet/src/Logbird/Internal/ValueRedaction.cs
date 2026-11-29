using System;
using System.Collections.Generic;
using System.Text;
using System.Text.RegularExpressions;

namespace Logbird.Internal;

internal sealed class ValueRedaction
{
    private const int MaxValueLength = 65_536;
    private const string Octet = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";

    // Keep the detector grammar and ordering in sync with the TypeScript SDK. The explicit
    // ASCII classes avoid differences in the engines' character classes and case folding.
    private static readonly Regex PemMarker = Pattern("""-----(BEGIN|END) ((?:[A-Z0-9]+ ){0,4}PRIVATE KEY)-----""");
    private static readonly Regex UrlCredentials = Pattern("""(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*://[^\x00-\x20:/@?#<>"']+:)[^\x00-\x20/@?#<>"']+@""");
    private static readonly Regex Authorization = Pattern("""(?<![A-Za-z0-9_-])([Bb][Ee][Aa][Rr][Ee][Rr][ \t]+)[A-Za-z0-9_~+/-]+(?:\.[A-Za-z0-9_~+/-]+)*={0,2}|(?<![A-Za-z0-9_-])([Bb][Aa][Ss][Ii][Cc][ \t]+)(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)(?![A-Za-z0-9+/=])""");
    private static readonly Regex Jwt = Pattern("""(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])""");
    private static readonly Regex ApiKey = Pattern("""(?<![A-Za-z0-9_-])(?:(?:lb|tm)_(?:read|ingest)_(?:[A-Za-z0-9]{48}|[A-Za-z0-9]{32})|gh[pos]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|npm_[A-Za-z0-9]{36}|(?:sk_live_|rk_live_|sk_test_)[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_])""");
    private static readonly Regex ApiKeyMarker = Pattern("[_-]|AKIA|ASIA|AIza");
    private static readonly Regex Card = Pattern("""(?<![0-9+])(?<![0-9][ -])[0-9](?:[ -]?[0-9]){12,}""");
    private static readonly Regex HasDigit = Pattern("[0-9]");
    private static readonly Regex Email = Pattern("""(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,8}([A-Za-z]{2,63})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])""");
    private static readonly Regex Phone = Pattern("""(?<![A-Za-z0-9_+])\+[1-9](?:[ -]?[0-9]){7,}(?![0-9])""");
    private static readonly Regex Iban = Pattern("""(?<![A-Za-z0-9_])[A-Za-z]{2}[0-9]{2}(?:[A-Za-z0-9]{11,30}|(?: [A-Za-z0-9]{4}){2,7} [A-Za-z0-9]{1,4})(?![A-Za-z0-9_])""");
    private static readonly Regex Ipv4 = Pattern($$"""(?<![A-Za-z0-9_.])(?:{{Octet}}\.){3}({{Octet}})(?![A-Za-z0-9_]|\.[0-9])""");

    private static Regex Pattern(string pattern) => new(pattern, RegexOptions.CultureInvariant);

    private readonly Func<string, string>[] _scans;

    internal ValueRedaction(ValueDetectors builtins, (Regex Pattern, string Replacement)[] patterns, string replacement)
    {
        var scans = new List<Func<string, string>>();
        Add(ValueDetectors.PrivateKey, value => RedactPrivateKeys(value, replacement));
        Add(ValueDetectors.UrlCredentials, value => value.Contains("://")
            ? UrlCredentials.Replace(value, match => match.Groups[1].Value + replacement + "@") : value);
        Add(ValueDetectors.Authorization, value => Authorization.Replace(value, match => (match.Groups[1].Success ? match.Groups[1].Value : match.Groups[2].Value) + replacement));
        Add(ValueDetectors.Jwt, value => value.Contains("eyJ") ? Jwt.Replace(value, _ => replacement) : value);
        Add(ValueDetectors.ApiKey, value => ApiKeyMarker.IsMatch(value) ? ApiKey.Replace(value, _ => replacement) : value);
        Add(ValueDetectors.PaymentCard, value => HasDigit.IsMatch(value) ? Card.Replace(value, match => RedactCard(match, value)) : value);
        Add(ValueDetectors.Email, value => Email.Replace(value, match => $"{match.Value[0]}***@***.{match.Groups[1].Value}"));
        Add(ValueDetectors.Phone, value => Phone.Replace(value, match => RedactPhone(match, value)));
        Add(ValueDetectors.Iban, value => Iban.Replace(value, match => RedactIban(match.Value)));
        Add(ValueDetectors.Ipv4, value => Ipv4.Replace(value, match => "***.***.***." + match.Groups[1].Value));
        foreach (var (pattern, literal) in patterns)
        {
            scans.Add(value => pattern.Replace(value, match => match.Length == 0 ? match.Value : literal));
        }

        _scans = scans.ToArray();
        void Add(ValueDetectors detector, Func<string, string> scan)
        {
            if ((builtins & detector) != 0) scans.Add(scan);
        }
    }

    internal string Scan(string value)
    {
        if (value.Length > MaxValueLength) return value;
        foreach (var scan in _scans)
        {
            value = scan(value);
            if (value.Length > MaxValueLength * 4) throw new ArgumentException("A redacted value exceeds 256 Ki UTF-16 code units.");
        }

        return value;
    }

    private static string RedactPrivateKeys(string value, string replacement)
    {
        if (!value.Contains("-----BEGIN ")) return value;
        var start = 0;
        var end = 0;
        string? label = null;
        StringBuilder? result = null;
        for (var marker = PemMarker.Match(value); marker.Success; marker = marker.NextMatch())
        {
            if (marker.Groups[1].Value == "BEGIN")
            {
                start = marker.Index;
                label = marker.Groups[2].Value;
            }
            else if (marker.Groups[2].Value == label)
            {
                (result ??= new()).Append(value, end, start - end).Append(replacement);
                end = marker.Index + marker.Length;
                label = null;
            }
        }

        return result is null ? value : result.Append(value, end, value.Length - end).ToString();
    }

    private static bool IsWordCharacter(string value, int index)
        => index >= 0 && index < value.Length && value[index] is (>= 'A' and <= 'Z') or (>= 'a' and <= 'z') or (>= '0' and <= '9') or '_';

    private static string RedactCard(Match match, string value)
    {
        if (IsWordCharacter(value, match.Index - 1) || IsWordCharacter(value, match.Index + match.Length))
            return match.Value;

        var digits = Digits(match.Value, 19);
        if (digits is null) return match.Value;
        var sum = 0;
        for (var i = digits.Length - 1; i >= 0; i--)
        {
            var digit = digits[i] - '0';
            var doubled = (digits.Length - i) % 2 == 0 ? digit * 2 : digit;
            sum += doubled > 9 ? doubled - 9 : doubled;
        }

        return sum % 10 == 0 ? "****" + LastFour(digits) : match.Value;
    }

    private static string RedactPhone(Match match, string value)
    {
        if (IsWordCharacter(value, match.Index + match.Length)) return match.Value;
        var digits = Digits(match.Value, 15);
        return digits is null ? match.Value : "+****" + LastFour(digits);
    }

    private static string? Digits(string candidate, int max)
    {
        if (candidate.Length > 2 * max) return null;
        var digits = new StringBuilder(candidate.Length);
        foreach (var ch in candidate)
        {
            if (ch is >= '0' and <= '9') digits.Append(ch);
        }

        return digits.Length <= max ? digits.ToString() : null;
    }

    private static string LastFour(string value) => value.Substring(value.Length - 4);

    private static string RedactIban(string candidate)
    {
        var compact = candidate.Replace(" ", "");
        if (compact.Length is < 15 or > 34) return candidate;
        var remainder = 0;
        // IBAN checksum order starts after the country and check digits, then wraps around.
        for (var i = 0; i < compact.Length; i++)
        {
            var ch = compact[(i + 4) % compact.Length];
            remainder = (ch < 'A' ? remainder * 10 + ch - '0' : remainder * 100 + char.ToUpperInvariant(ch) - 'A' + 10) % 97;
        }

        return remainder == 1 ? "****" + LastFour(compact) : candidate;
    }
}
