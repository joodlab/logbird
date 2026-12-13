namespace Logbird;

/// <summary>Correlation and request details for an event.</summary>
public sealed class AuditContext
{
    private string? _parentEventId;
    private AuditGeo? _geo;
    private AuditClient? _client;

    /// <summary>Groups a request, the jobs it started and every record they changed. Carry it into background jobs.</summary>
    public string? OperationId { get; set; }

    /// <summary>The id of the event that caused this one, forming a causation tree.</summary>
    public string? ParentEventId
    {
        get => _parentEventId;
        set
        {
            _parentEventId = value;
            HasParentEventId = true;
        }
    }

    internal bool HasParentEventId { get; private set; }

    /// <summary>The request id, for example <c>HttpContext.TraceIdentifier</c> or an <c>X-Request-Id</c> header.</summary>
    public string? RequestId { get; set; }

    /// <summary>The W3C trace id (32 hex characters), linking the event to your distributed traces.</summary>
    public string? TraceId { get; set; }

    /// <summary>The client IP address.</summary>
    public string? Ip { get; set; }

    /// <summary>The client user agent.</summary>
    public string? UserAgent { get; set; }

    /// <summary>Browser, operating system and device. An explicit null suppresses scoped and default values.</summary>
    public AuditClient? Client
    {
        get => _client;
        set
        {
            _client = value;
            HasClient = true;
        }
    }

    internal bool HasClient { get; private set; }

    /// <summary>The client's approximate location, for example from a trusted edge proxy.</summary>
    public AuditGeo? Geo
    {
        get => _geo;
        set
        {
            _geo = value;
            HasGeo = true;
        }
    }

    internal bool HasGeo { get; private set; }

    internal AuditContext Clone() => (AuditContext)MemberwiseClone();
}

/// <summary>Client information supplied by the sender or derived by Logbird from the user agent.</summary>
public sealed class AuditClient
{
    /// <summary>The browser family and version, when available.</summary>
    public AuditClientProduct? Browser { get; init; }

    /// <summary>The operating system family and version, when available.</summary>
    public AuditClientProduct? Os { get; init; }

    /// <summary>The device category, for example desktop, mobile, tablet, bot or unknown.</summary>
    public string? Device { get; init; }
}

/// <summary>A browser or operating system family and version.</summary>
public sealed class AuditClientProduct
{
    /// <summary>The product family.</summary>
    public string? Name { get; init; }

    /// <summary>The product version.</summary>
    public string? Version { get; init; }
}

/// <summary>Approximate location. Every field is optional.</summary>
public sealed class AuditGeo
{
    /// <summary>The upper-case, two-letter country code.</summary>
    public string? Country { get; init; }

    /// <summary>The region, up to 128 characters.</summary>
    public string? Region { get; init; }

    /// <summary>The city, up to 128 characters.</summary>
    public string? City { get; init; }
}
