using System;
using System.Collections.Generic;
using System.Security.Claims;
using Microsoft.AspNetCore.Http;

namespace Logbird.AspNetCore;

/// <summary>
/// How each request fills the audit context. The defaults work with typical JWT and cookie authentication; replace a
/// resolver when your claims differ. Every value an event sets explicitly wins over these.
/// </summary>
public sealed class LogbirdRequestOptions
{
    /// <summary>
    /// The executor id for events recorded during requests and by <see cref="IAuditLogFactory"/>, for example
    /// <c>billing-api</c>. Defaults to the application name.
    /// </summary>
    public string? ServiceName { get; set; }

    /// <summary>
    /// Which empty fields an event is filled with when its <c>Record</c> call passes no <c>fill</c> of its own (a call's own
    /// value replaces this one). Defaults to <see cref="AuditFill.All"/>; remove <see cref="AuditFill.Ip"/> or
    /// <see cref="AuditFill.UserAgent"/>, for example, to leave them out by default.
    /// </summary>
    public AuditFill Fill { get; set; } = AuditFill.All;

    /// <summary>Fallback parties, metadata and context for requests and jobs, copied when the audit service initializes.</summary>
    public AuditScope? Defaults { get; set; }

    /// <summary>Opt in to a summary event for selected HTTP methods.</summary>
    /// <remarks>
    /// The summary is queued when the ASP.NET Core request pipeline returns to Logbird's middleware. The response
    /// body may already have reached the client. <see cref="ILogbirdClient.FlushAsync"/> covers events already
    /// queued when it is called, so a flush triggered by receipt of the body can finish before the summary is
    /// queued. The running client then sends the summary on its regular background delivery schedule.
    /// </remarks>
    public RequestAuditOptions? AutoTrack { get; set; }

    /// <summary>Read location headers from this trusted edge. Use only if the edge overwrites incoming headers.</summary>
    public AuditGeoPreset Geo { get; set; }

    /// <summary>Resolves location for a request. A null result falls back to the edge and defaults.</summary>
    public Func<HttpContext, AuditGeo?>? ResolveGeo { get; set; }

    /// <summary>
    /// Claim types tried, in order, for the actor id. Defaults to <c>sub</c> and <see cref="ClaimTypes.NameIdentifier"/>.
    /// The default resolvers read only the request's authenticated primary identity (<c>HttpContext.User.Identity</c>).
    /// </summary>
    public IList<string> ActorIdClaimTypes { get; } = ["sub", ClaimTypes.NameIdentifier];

    /// <summary>Claim types tried, in order, for the actor's display name. Defaults to <c>name</c> and <see cref="ClaimTypes.Name"/>.</summary>
    public IList<string> ActorNameClaimTypes { get; } = ["name", ClaimTypes.Name];

    /// <summary>
    /// Claim types tried, in order, for the actor's email. Empty by default, so no email is recorded unless you opt in
    /// (for example with <c>email</c> and <see cref="ClaimTypes.Email"/>).
    /// </summary>
    public IList<string> ActorEmailClaimTypes { get; } = [];

    /// <summary>Claim types tried, in order, for the tenant id. Defaults to <c>tenant_id</c>.</summary>
    public IList<string> TenantIdClaimTypes { get; } = ["tenant_id"];

    /// <summary>
    /// Resolves the actor for a request. Defaults to a <c>user</c> actor from the claims above when the request is
    /// authenticated. A null result or a thrown exception falls back to <see cref="Defaults"/>. A throwing resolver's
    /// exception type is reported. Runs on the request thread when an event is recorded. An event recorded from inside
    /// a resolver uses fallback values without calling the resolvers again.
    /// </summary>
    public Func<HttpContext, AuditActor?>? ResolveActor { get; set; }

    /// <summary>Resolves the tenant for a request. Defaults to the tenant claim above. Same rules as <see cref="ResolveActor"/>.</summary>
    public Func<HttpContext, AuditTenant?>? ResolveTenant { get; set; }

    /// <summary>Resolves the impersonator (for example a support agent acting as the user). None by default.</summary>
    public Func<HttpContext, AuditImpersonator?>? ResolveImpersonator { get; set; }

    /// <summary>
    /// Use an incoming <c>X-Request-Id</c> header as the request id when present (a longer value than 256 characters is
    /// ignored, never cut); otherwise <see cref="HttpContext.TraceIdentifier"/>. Defaults to <see langword="false"/>.
    /// </summary>
    /// <remarks>
    /// Turn it on only behind a trusted ingress (a gateway or load balancer) that sets this header itself, or strips or
    /// overwrites one a client sent. Any caller can send the header, so without that a client chooses the request id its
    /// events are recorded and searched under, and can make unrelated requests look like one.
    /// </remarks>
    public bool UseRequestIdHeader { get; set; }

    /// <summary>
    /// Use an incoming <c>X-Logbird-Operation</c> header as the operation id, so one operation can span services. When it
    /// is off, absent or longer than 256 characters, each request gets a new operation id. Defaults to
    /// <see langword="false"/>.
    /// </summary>
    /// <remarks>
    /// Turn it on only for traffic between your own services, behind a trusted ingress that strips or overwrites the
    /// header on requests from outside. Any caller can send it, so without that a client can group its requests with
    /// someone else's operation in the audit trail.
    /// </remarks>
    public bool UseOperationHeader { get; set; }
}

/// <summary>Trusted edge headers used to populate <c>context.geo</c>.</summary>
public enum AuditGeoPreset
{
    /// <summary>Ignore edge geo headers.</summary>
    None,

    /// <summary>Read the Cloudflare country header (<c>CF-IPCountry</c>).</summary>
    Cloudflare,

    /// <summary>Read the Vercel country, region and city headers.</summary>
    Vercel,
}

/// <summary>Controls the automatic HTTP request event.</summary>
public sealed class RequestAuditOptions
{
    private static readonly IReadOnlyCollection<string> DefaultMethods = Array.AsReadOnly(new[] { "POST", "PUT", "PATCH", "DELETE" });

    /// <summary>Methods compared without regard to case. Defaults to POST, PUT, PATCH and DELETE.</summary>
    public IReadOnlyCollection<string> Methods { get; set; } = DefaultMethods;

    /// <summary>Returns true to skip a request. Runs before the handler in parent mode and after it otherwise.</summary>
    public Func<HttpContext, bool>? Skip { get; set; }

    /// <summary>
    /// Reserve the request event's id at the start and use it as the default parent for the request's events.
    /// The summary keeps its reserved id through <see cref="LogbirdOptions.BeforeSend"/>.
    /// </summary>
    public bool AsParent { get; set; }

    /// <summary>Include up to 256 characters of the exception message. Off by default.</summary>
    public bool IncludeErrorMessage { get; set; }

    /// <summary>Record the matched route template as the path. When unavailable, omit the path entirely.</summary>
    public bool UseRouteTemplate { get; set; }
}
