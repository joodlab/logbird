using System;
using System.Buffers;
using System.Text;
using Microsoft.AspNetCore.Http;
using Logbird.Internal;

namespace Logbird.AspNetCore;

internal static class EdgeGeo
{
    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    public static AuditGeo? Read(IHeaderDictionary headers, AuditGeoPreset preset, AuditSink sink)
    {
        var country = preset switch
        {
            AuditGeoPreset.Cloudflare => Country(headers["CF-IPCountry"].ToString(), sink),
            AuditGeoPreset.Vercel => Country(headers["X-Vercel-IP-Country"].ToString(), sink),
            _ => null,
        };
        var region = preset == AuditGeoPreset.Vercel ? Text(headers["X-Vercel-IP-Country-Region"].ToString(), "region", sink) : null;
        var city = preset == AuditGeoPreset.Vercel ? Text(headers["X-Vercel-IP-City"].ToString(), "city", sink) : null;
        return country is null && region is null && city is null ? null : new AuditGeo { Country = country, Region = region, City = city };
    }

    private static string? Country(string raw, AuditSink sink)
    {
        var value = EventJson.JsTrim(raw).ToUpperInvariant();
        if (value is "" or "XX" or "T1")
        {
            return null;
        }

        if (GeoValidation.IsCountry(value))
        {
            return value;
        }

        sink.InvalidGeo("country");
        return null;
    }

    private static string? Text(string value, string field, AuditSink sink)
    {
        try
        {
            var decoded = EventJson.JsTrim(Decode(value));
            if (GeoValidation.IsText(decoded))
            {
                return decoded.Length == 0 ? null : decoded;
            }
        }
        catch (Exception e) when (e is FormatException or DecoderFallbackException)
        {
            // Malformed escapes or UTF-8 are equivalent to an invalid location.
        }

        sink.InvalidGeo(field);
        return null;
    }

    private static string Decode(string value)
    {
        if (!value.Contains('%'))
        {
            return value;
        }

        var result = new StringBuilder(value.Length);
        var escaped = new ArrayBufferWriter<byte>();
        for (var i = 0; i < value.Length;)
        {
            if (value[i] != '%')
            {
                result.Append(value[i++]);
                continue;
            }

            escaped.Clear();
            do
            {
                if (i + 2 >= value.Length || !byte.TryParse(value.AsSpan(i + 1, 2),
                    System.Globalization.NumberStyles.AllowHexSpecifier, System.Globalization.CultureInfo.InvariantCulture, out var next))
                {
                    throw new FormatException();
                }

                escaped.GetSpan(1)[0] = next;
                escaped.Advance(1);
                i += 3;
            }
            while (i < value.Length && value[i] == '%');

            result.Append(StrictUtf8.GetString(escaped.WrittenSpan));
        }

        return result.ToString();
    }
}
