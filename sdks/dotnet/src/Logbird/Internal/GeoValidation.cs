using System;

namespace Logbird.Internal;

internal static class GeoValidation
{
    public static bool IsCountry(string value)
        => value.Length == 2 && value[0] is >= 'A' and <= 'Z' && value[1] is >= 'A' and <= 'Z';

    public static bool IsText(string value)
        => value.Length <= 128 && !EntityIds.HasLoneSurrogate(value);

    public static AuditGeo? Clean(AuditGeo geo, Action<string> warn)
    {
        var country = Check(geo.Country, IsCountry, "country", warn);
        var region = Check(geo.Region, IsText, "region", warn);
        var city = Check(geo.City, IsText, "city", warn);
        return country is null && region is null && city is null ? null
            : country == geo.Country && region == geo.Region && city == geo.City ? geo
            : new AuditGeo { Country = country, Region = region, City = city };
    }

    private static string? Check(string? value, Func<string, bool> valid, string field, Action<string> warn)
    {
        if (value is null || valid(value))
        {
            return value;
        }

        warn(field);
        return null;
    }
}
