using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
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
    private static readonly Regex UrlCredentials = Pattern("""(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*://[^\x00-\x20:/@?#<>"']*:)[^\x00-\x20/@?#<>"']+@""");
    private static readonly Regex Authorization = Pattern(
        "(?<![A-Za-z0-9_-])((?:" + Redactor.AsciiCaseless("proxy-") + ")?" + Redactor.AsciiCaseless("authorization") +
        """["']?[ \t]*[:=][ \t]*(?:["'][ \t]*)?)?(""" + Redactor.AsciiCaseless("bearer") + "|" + Redactor.AsciiCaseless("basic") +
        """)[ \t]+""");
    private static readonly Regex Token68 = Pattern("""\G([A-Za-z0-9._~+/-]+)=*""");
    private static readonly Regex TokenMarker = Pattern("[0-9._~+/-]");
    private static readonly Regex Base64 = Pattern("""\A[A-Za-z0-9+/]+={0,2}\z""");
    private static readonly Regex Jwt = Pattern("""(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])""");
    private static readonly Regex ApiKey = Pattern("""(?<![A-Za-z0-9_-])(?:(?:lb|tm)_(?:read|ingest)_(?:[A-Za-z0-9]{48}|[A-Za-z0-9]{32})|gh[pos]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|npm_[A-Za-z0-9]{36}|(?:sk_live_|rk_live_|sk_test_)[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_])""");
    private static readonly Regex ApiKeyMarker = Pattern("[_-]|AKIA|ASIA|AIza");
    private static readonly Regex DigitRun = Pattern("[0-9]+");
    private static readonly Regex Email = Pattern("""(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,8}([A-Za-z]{2,63})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])""");
    private static readonly Regex Phone = Pattern("""(?<![A-Za-z0-9_+])\+[1-9](?:[ -]?[0-9]){7,}(?![0-9])""");
    private static readonly Regex Iban = Pattern("""(?<![A-Za-z0-9_])[A-Za-z]{2}[0-9]{2}(?:[A-Za-z0-9]{11,30}|(?: [A-Za-z0-9]{4}){2,7} [A-Za-z0-9]{1,4})(?![A-Za-z0-9_])""");
    // SWIFT IBAN Registry, release 103 (September 2026), registered national lengths.
    private static readonly Dictionary<string, int> IbanLengths = (
        "AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 " +
        "DE22 DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 " +
        "GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 " +
        "LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 " +
        "PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 " +
        "SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30"
    ).Split(' ').ToDictionary(entry => entry.Substring(0, 2), entry => (entry[2] - '0') * 10 + entry[3] - '0');
    private static readonly Regex Ipv4 = Pattern($$"""(?<![A-Za-z0-9_.])(?:{{Octet}}\.){3}({{Octet}})(?![A-Za-z0-9_]|\.[0-9])""");
    private static readonly Regex PatternToken = Pattern("""\\[\s\S]|\[|\]""");

    private static Regex Pattern(string pattern) => new(pattern, RegexOptions.CultureInvariant);

    private readonly Func<string, string>[] _scans;

    internal ValueRedaction(ValueDetectors builtins, (Regex Pattern, string Replacement)[] patterns, string replacement)
    {
        var scans = new List<Func<string, string>>();
        Add(ValueDetectors.PrivateKey, value => RedactPrivateKeys(value, replacement));
        Add(ValueDetectors.UrlCredentials, value => value.Contains("://")
            ? UrlCredentials.Replace(value, match => match.Groups[1].Value + replacement + "@") : value);
        Add(ValueDetectors.Authorization, value => RedactAuthorization(value, replacement));
        Add(ValueDetectors.Jwt, value => value.Contains("eyJ") ? Jwt.Replace(value, _ => replacement) : value);
        Add(ValueDetectors.ApiKey, value => ApiKeyMarker.IsMatch(value) ? ApiKey.Replace(value, _ => replacement) : value);
        Add(ValueDetectors.PaymentCard, RedactCards);
        Add(ValueDetectors.Email, value => Email.Replace(value, match => $"{match.Value[0]}***@***.{match.Groups[1].Value}"));
        Add(ValueDetectors.Phone, value => Phone.Replace(value, match => RedactPhone(match, value)));
        Add(ValueDetectors.Iban, value => Iban.Replace(value, match => RedactIban(match.Value)));
        Add(ValueDetectors.Ipv4, value => Ipv4.Replace(value, match => "***.***.***." + match.Groups[1].Value));
        foreach (var (pattern, literal) in patterns)
        {
            var portable = CustomValuePattern(pattern);
            scans.Add(value => portable.Replace(value, match => match.Length == 0 ? match.Value : literal));
        }

        _scans = scans.ToArray();
        void Add(ValueDetectors detector, Func<string, string> scan)
        {
            if ((builtins & detector) != 0) scans.Add(scan);
        }
    }

    private static Regex CustomValuePattern(Regex pattern)
    {
        var insideClass = false;
        var source = pattern.ToString();
        var portable = PatternToken.Replace(source, token =>
        {
            if (token.Value == "[") insideClass = true;
            if (token.Value == "]") insideClass = false;
            if (token.Length < 2) return token.Value;
            var (chars, inverted) = char.ToLowerInvariant(token.Value[1]) switch
            {
                'd' => ("0-9", """\x00-\x2F\x3A-\uFFFF"""),
                'w' => ("A-Za-z0-9_", """\x00-\x2F\x3A-\x40\x5B-\x5E\x60\x7B-\uFFFF"""),
                's' => ("""\x09-\x0D\x20""", """\x00-\x08\x0E-\x1F\x21-\uFFFF"""),
                _ => (null, null),
            };
            if (chars is null) return token.Value;
            var negated = char.IsUpper(token.Value[1]);
            if (insideClass) return negated ? inverted! : chars;
            return negated ? "[^" + chars + "]" : "[" + chars + "]";
        });
        return portable == source ? pattern : new Regex(portable, pattern.Options, pattern.MatchTimeout);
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

    private static string RedactAuthorization(string value, string replacement)
    {
        var copied = 0;
        StringBuilder? result = null;
        // A rejected token may itself begin a header, so only skip past accepted credentials.
        for (var scheme = Authorization.Match(value); scheme.Success; scheme = scheme.NextMatch())
        {
            if (scheme.Index < copied) continue;
            var start = scheme.Index + scheme.Length;
            var token = Token68.Match(value, start);
            if (!token.Success) continue;
            if (!scheme.Groups[1].Success && !IsStandaloneCredential(scheme.Groups[2].Value, token))
                continue;
            (result ??= new()).Append(value, copied, start - copied).Append(replacement);
            copied = start + token.Length;
        }

        return result is null ? value : result.Append(value, copied, value.Length - copied).ToString();
    }

    private static bool IsStandaloneCredential(string scheme, Match token)
    {
        if (!string.Equals(scheme, "Basic", StringComparison.OrdinalIgnoreCase))
            return token.Groups[1].Length >= 20 && TokenMarker.IsMatch(token.Groups[1].Value);
        return token.Length % 4 == 0 && Base64.IsMatch(token.Value) && Array.IndexOf(Convert.FromBase64String(token.Value), (byte)':') >= 0;
    }

    private static bool CardIssuerLength(char[] digits, int length)
    {
        var firstTwo = (digits[0] - '0') * 10 + digits[1] - '0';
        var firstThree = firstTwo * 10 + digits[2] - '0';
        var firstFour = firstThree * 10 + digits[3] - '0';
        if (digits[0] == '4') return length is 13 or 16 or 19;
        if (firstTwo is >= 51 and <= 55 || firstFour is >= 2221 and <= 2720) return length == 16;
        if (firstTwo is 34 or 37) return length == 15;
        if (firstTwo == 36) return length >= 14;
        if (firstThree is >= 300 and <= 305 || firstTwo is 38 or 39) return length == 14 || length >= 16;
        if (firstFour == 6011 || firstThree is >= 644 and <= 649 || firstTwo == 65) return length >= 16;
        return (firstFour is >= 3528 and <= 3589 || firstTwo == 62) && length >= 16;
    }

    private static bool PassesLuhn(char[] digits, int length)
    {
        var sum = 0;
        for (var i = length - 1; i >= 0; i--)
        {
            var digit = digits[i] - '0';
            var doubled = (length - i) % 2 == 0 ? digit * 2 : digit;
            sum += doubled > 9 ? doubled - 9 : doubled;
        }

        return sum % 10 == 0;
    }

    private static bool IsDigit(string value, int index) => index < value.Length && value[index] is >= '0' and <= '9';

    private static bool IsCardWordCharacter(string value, int index)
    {
        if (index < 0 || index >= value.Length) return false;
        if (value[index] <= '\u007F') return IsWordCharacter(value, index);
        if (index > 0 && char.IsLowSurrogate(value[index]) && char.IsHighSurrogate(value[index - 1])) index--;
        return CharUnicodeInfo.GetUnicodeCategory(value, index) is <= UnicodeCategory.OtherLetter
            or UnicodeCategory.DecimalDigitNumber or UnicodeCategory.LetterNumber or UnicodeCategory.OtherNumber;
    }

    private static string RedactCards(string value)
    {
        var copied = 0;
        StringBuilder? result = null;
        char[]? digits = null;
        // A digit run supplies a candidate start. Each attempt visits at most 19 digits.
        for (var run = DigitRun.Match(value); run.Success; run = run.NextMatch())
        {
            var start = run.Index;
            if (start < copied || run.Length > 19 || value[start] is < '2' or > '6' ||
                (start > 0 && (value[start - 1] is '+' or '_' or '/' or '#' or '-' || IsCardWordCharacter(value, start - 1))))
                continue;

            digits ??= new char[19];
            var cardEnd = start;
            var cardLength = 0;
            var length = 0;
            var end = start;
            while (length < 19)
            {
                digits[length++] = value[end++];
                if (IsDigit(value, end)) continue;
                var next = end < value.Length ? value[end] : '\0';
                var anotherGroup = next is ' ' or '-' && IsDigit(value, end + 1);
                if (length >= 13 && !(anotherGroup && next == '-') && !IsCardWordCharacter(value, end)
                    && CardIssuerLength(digits, length) && PassesLuhn(digits, length))
                {
                    cardEnd = end;
                    cardLength = length;
                    if (length == end - start) break;
                }

                if (!anotherGroup) break;
                end++;
            }

            if (cardEnd == start) continue;
            (result ??= new()).Append(value, copied, start - copied).Append("****").Append(digits, cardLength - 4, 4);
            copied = cardEnd;
        }

        return result is null ? value : result.Append(value, copied, value.Length - copied).ToString();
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
        if (!IbanLengths.TryGetValue(candidate.Substring(0, 2).ToUpperInvariant(), out var length)) return candidate;
        var grouped = candidate[4] == ' ';
        var end = grouped ? length + (length - 1) / 4 : length;
        if (candidate.Length != end && !(grouped && end < candidate.Length && candidate[end] == ' ')) return candidate;
        var compact = candidate.Substring(0, end).Replace(" ", "");
        if (compact.Length != length) return candidate;
        var remainder = 0;
        // IBAN checksum order starts after the country and check digits, then wraps around.
        for (var i = 0; i < compact.Length; i++)
        {
            var ch = compact[(i + 4) % compact.Length];
            remainder = (ch < 'A' ? remainder * 10 + ch - '0' : remainder * 100 + char.ToUpperInvariant(ch) - 'A' + 10) % 97;
        }

        if (remainder != 1) return candidate;
        var mask = "****" + LastFour(compact);
        return end == candidate.Length ? mask : new StringBuilder(mask).Append(candidate, end, candidate.Length - end).ToString();
    }
}
