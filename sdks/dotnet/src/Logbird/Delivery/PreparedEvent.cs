using System;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using Logbird.Internal;

namespace Logbird.Delivery;

/// <summary>
/// An event as it will be sent on every attempt. Store <see cref="Id"/> and <see cref="Json"/>, send them until Logbird
/// answers for the event, and never rebuild the JSON from the event: Logbird keeps one event per id and refuses other
/// content for it.
/// </summary>
public sealed class PreparedEvent
{
    /// <summary>Restores an event that <see cref="EventPreparer"/> prepared and you stored.</summary>
    /// <param name="id">The stored <see cref="Id"/>.</param>
    /// <param name="json">The stored <see cref="Json"/>, unchanged.</param>
    public PreparedEvent(string id, string json)
    {
        Id = Guard.NotBlank(id, nameof(id));
        Json = Guard.NotBlank(json, nameof(json));
    }

    /// <summary>The event id.</summary>
    public string Id { get; }

    /// <summary>The exact JSON text to send. It holds the redacted event, so it can still be personal data.</summary>
    public string Json { get; }

    /// <summary>
    /// Whether a stored <see cref="EventDetail.Payload"/> holds the same values as this event. Key order and number
    /// spelling are ignored, as they are when Logbird compares two events with one id.
    /// </summary>
    /// <param name="payload">The payload Logbird returned.</param>
    public bool HasSameContent(JsonElement payload)
    {
        using var sent = JsonDocument.Parse(Json, new JsonDocumentOptions { MaxDepth = JsonSize.MaxEventJson + 1 });
        return SameJson.Equal(sent.RootElement, payload);
    }
}

/// <summary>
/// Fixes an event's id, time and redacted JSON once, for an application that stores events before sending them (a
/// transactional outbox). It is thread-safe and does no I/O. <see cref="LogbirdOptions.BeforeSend"/> and the request
/// context of <c>Logbird.AspNetCore</c> do not apply here: put the actor, tenant and context on the event.
/// </summary>
public sealed class EventPreparer
{
    private const int MaxIdLength = 256;

    private readonly Redactor? _redactor;
    private readonly string? _environment;
    private readonly string? _source;
    private readonly Action<LogbirdEventWarning>? _onWarning;

    /// <summary>Creates a preparer.</summary>
    /// <param name="redaction">Redaction rules. Defaults to the same rules as <see cref="LogbirdOptions.Redaction"/>.</param>
    /// <param name="environment">The default <see cref="AuditEvent.Environment"/>.</param>
    /// <param name="source">The default <see cref="AuditEvent.Source"/>.</param>
    /// <param name="onWarning">
    /// Receives, on the calling thread, what <see cref="LogbirdClient"/> would report about an event it still sends: an
    /// omitted <c>geo</c> or <c>client</c> value, a cut change comparison or an identifier a server may index differently.
    /// </param>
    public EventPreparer(RedactionOptions? redaction = null, string? environment = null, string? source = null, Action<LogbirdEventWarning>? onWarning = null)
    {
        _redactor = (redaction ?? new RedactionOptions()).CreateRedactor();
        _environment = environment;
        _source = source;
        _onWarning = onWarning;
    }

    /// <summary>
    /// Prepares an event. A missing id becomes a UUIDv7 and a missing time becomes now, so set both yourself when the same
    /// event may be prepared twice.
    /// </summary>
    /// <param name="auditEvent">The event. It is not changed.</param>
    /// <exception cref="ArgumentException">
    /// Logbird would refuse the event: no action, an invalid id, more than 256 KB, or JSON that nests too deeply or cannot
    /// be written. The message never contains event data.
    /// </exception>
    public PreparedEvent Prepare(AuditEvent auditEvent)
    {
        Guard.NotNull(auditEvent, nameof(auditEvent));
        if (LogbirdClient.RefuseBeforeCopy(auditEvent) is { } refusal)
        {
            throw new ArgumentException(refusal.Detail, nameof(auditEvent));
        }

        var action = auditEvent.Action;
        if (string.IsNullOrWhiteSpace(action))
        {
            throw new ArgumentException("An audit event needs an action.", nameof(auditEvent));
        }

        var id = EventJson.JsTrim(auditEvent.Id ?? LogbirdClient.NewEventId());

        // The server refuses these ids, and a database may not be able to store NUL or a lone surrogate.
        if (id.Length is 0 or > MaxIdLength || id.Contains('\0') || EntityIds.HasLoneSurrogate(id))
        {
            throw new ArgumentException($"An event id must have 1 to {MaxIdLength} characters, without NUL or lone surrogates.", nameof(auditEvent));
        }

        byte[]? json;
        try
        {
            var node = EventJson.ToJsonObject(auditEvent, id, auditEvent.OccurredAt ?? DateTimeOffset.UtcNow, _environment, _source, fullEnvelope: true,
                auditEvent.ContextOrNull?.Geo is null ? null : field => Warn(id, action, "geo_invalid", "Logbird omitted invalid context.geo." + field + "."),
                auditEvent.ContextOrNull?.Client is null ? null : field => Warn(id, action, "client_invalid", "Logbird omitted invalid context.client." + field + "."));
            _redactor?.RedactInPlace(node);
            json = JsJson.ToUtf8((JsonNode)node, LogbirdClient.MaxEventBytes);
        }
        catch (Exception e)
        {
            // A redaction pattern or a JSON value can quote event data in its message, so only the type is reported.
            throw new ArgumentException("The audit event could not be written as JSON: " + e.GetType().Name, nameof(auditEvent));
        }

        if (json is null)
        {
            throw new ArgumentException("The audit event exceeds 256 KB.", nameof(auditEvent));
        }

        if (_onWarning is not null)
        {
            ReportWarnings(auditEvent, id, action);
        }

        return new PreparedEvent(id, System.Text.Encoding.UTF8.GetString(json));
    }

    private void ReportWarnings(AuditEvent auditEvent, string id, string action)
    {
        if (auditEvent.HasCutComparison)
        {
            Warn(id, action, "changes_truncated", "Logbird's change comparison exceeded its traversal or output limit.");
        }

        var identifiers = new System.Collections.Generic.List<EntityIds.Warning>();
        EntityIds.Inspect(auditEvent, identifiers);
        foreach (var identifier in identifiers)
        {
            var reason = EntityIds.Describe(identifier);
            Warn(id, action, reason, "Logbird warning about an event it is sending: " + reason);
        }
    }

    private void Warn(string id, string action, string reason, string message)
        => _onWarning?.Invoke(new LogbirdEventWarning(id, action, reason, message));
}
