using System;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using Logbird.Internal;

namespace Logbird.AspNetCore;

/// <summary>Fields to set for subsequent events in a request or job. Omitted properties keep their previous values.</summary>
public sealed class AuditScope
{
    internal static readonly AuditScope Empty = new();

    internal ScopeValue<AuditActor> ActorValue { get; init; }

    /// <summary>Who is acting. An explicit null clears the scoped value and suppresses the fallback.</summary>
    public AuditActor? Actor { get => ActorValue.Value; init => ActorValue = new(true, value); }

    internal ScopeValue<AuditImpersonator> ImpersonatorValue { get; init; }

    /// <summary>Who is impersonating the actor. An explicit null clears the scoped value and suppresses the fallback.</summary>
    public AuditImpersonator? Impersonator { get => ImpersonatorValue.Value; init => ImpersonatorValue = new(true, value); }

    internal ScopeValue<AuditTenant> TenantValue { get; init; }

    /// <summary>Which tenant the operation belongs to. An explicit null clears the scoped value and suppresses the fallback.</summary>
    public AuditTenant? Tenant { get => TenantValue.Value; init => TenantValue = new(true, value); }

    /// <summary>Metadata keys to add or replace. Existing keys omitted here are kept.</summary>
    public JsonObject? Metadata { get; init; }

    /// <summary>Remove one scoped metadata key before applying this patch. The configured default can then apply again.</summary>
    public string? RemoveMetadataKey { get; init; }

    /// <summary>Request details to add or replace.</summary>
    public AuditScopeContext? Context { get; init; }
}

/// <summary>Context fields an audit scope can supply. Correlation ids are assigned by the request or job.</summary>
public sealed class AuditScopeContext
{
    internal ScopeValue<string> ParentEventIdValue { get; init; }

    /// <summary>The parent event for subsequent events and carriers. An explicit null suppresses the fallback.</summary>
    public string? ParentEventId { get => ParentEventIdValue.Value; init => ParentEventIdValue = new(true, value); }

    internal ScopeValue<string> IpValue { get; init; }

    /// <summary>The client IP address. An explicit null suppresses the fallback.</summary>
    public string? Ip { get => IpValue.Value; init => IpValue = new(true, value); }

    internal ScopeValue<string> UserAgentValue { get; init; }

    /// <summary>The client user agent. An explicit null suppresses the fallback.</summary>
    public string? UserAgent { get => UserAgentValue.Value; init => UserAgentValue = new(true, value); }

    internal ScopeValue<AuditClient> ClientValue { get; init; }

    /// <summary>The client information. An explicit null suppresses the fallback.</summary>
    public AuditClient? Client { get => ClientValue.Value; init => ClientValue = new(true, value); }

    internal ScopeValue<AuditGeo> GeoValue { get; init; }

    /// <summary>The client's approximate location. An explicit null suppresses the fallback.</summary>
    public AuditGeo? Geo { get => GeoValue.Value; init => GeoValue = new(true, value); }

}

internal readonly record struct ScopeValue<T>(bool IsSet, T? Value)
    where T : class
{
    public ScopeValue<T> Over(ScopeValue<T> fallback) => IsSet ? this : fallback;
    public T? Or(T? fallback) => IsSet ? Value : fallback;
    public T? Or(Func<T?> fallback) => IsSet ? Value : fallback();
}

/// <summary>Atomically replaces one owned snapshot. Readers can use a snapshot without holding the lock.</summary>
internal sealed class AuditScopeState(AuditSink sink)
{
    private const int MaxBytes = 64 * 1024;
    private readonly object _gate = new();
    private AuditScope _current = AuditScope.Empty;
    private int _metadataContentBytes;

    public AuditScope Current => Volatile.Read(ref _current);

    public void Set(AuditScope values)
    {
        try
        {
            // Run application serializers and the diagnostic callback outside the scope lock.
            var patch = Snapshot(values, sink);
            lock (_gate)
            {
                var next = Merge(patch, _current);
                // Measure the envelope with an empty metadata object so commas, keys and explicit clears still
                // count exactly. Only a metadata patch changes the bytes inside those braces.
                var envelopeBytes = Encode(next, next.Context, emptyMetadata: true).Length;
                if (!ReferenceEquals(next.Metadata, _current.Metadata))
                {
                    _metadataContentBytes = Encode(next, next.Context).Length - envelopeBytes;
                }
                else if (envelopeBytes + _metadataContentBytes > MaxBytes)
                {
                    throw new InvalidOperationException();
                }

                Volatile.Write(ref _current, next);
            }
        }
        catch (Exception)
        {
            sink.Warn("capture_failed", "Logbird could not capture audit scope values.");
        }
    }

    public static AuditScope Snapshot(AuditScope values, AuditSink sink)
    {
        if ((values.Actor is { } actor && !AuditCarrier.Writable(actor))
            || (values.Impersonator is { } impersonator && !AuditCarrier.Writable(impersonator))
            || (values.Tenant is { } tenant && !AuditCarrier.Writable(tenant))
            || !AuditCarrier.Writable(values.Context?.ParentEventId))
        {
            throw new InvalidOperationException();
        }

        var context = values.Context;
        if (context?.Geo is { } geo)
        {
            var clean = GeoValidation.Clean(geo, sink.InvalidGeo);
            context = new AuditScopeContext
            {
                ParentEventIdValue = context.ParentEventIdValue,
                IpValue = context.IpValue,
                UserAgentValue = context.UserAgentValue,
                ClientValue = context.ClientValue,
                GeoValue = clean is null ? default : new(true, clean),
            };
        }

        var wire = Encode(values, context);
        var json = JsonNode.Parse(wire.AsSpan(), documentOptions: new JsonDocumentOptions { MaxDepth = JsonSize.MaxEventJson });
        return new AuditScope
        {
            ActorValue = values.ActorValue,
            ImpersonatorValue = values.ImpersonatorValue,
            TenantValue = values.TenantValue,
            Context = context,
            Metadata = (JsonObject?)json?["metadata"],
            RemoveMetadataKey = values.RemoveMetadataKey,
        };
    }

    private static byte[] Encode(AuditScope scope, AuditScopeContext? context, bool emptyMetadata = false)
    {
        var e = new AuditEvent(string.Empty)
        {
            Actor = scope.Actor,
            Impersonator = scope.Impersonator,
            Tenant = scope.Tenant,
            Metadata = emptyMetadata && scope.Metadata is not null ? new JsonObject() : scope.Metadata!,
        };
        if (context is not null)
        {
            e.Context = new AuditContext
            {
                ParentEventId = context.ParentEventId,
                Ip = context.Ip,
                UserAgent = context.UserAgent,
                Client = context.Client,
                Geo = context.Geo,
            };
        }

        if (JsonSize.Measure(e, MaxBytes) != JsonSize.Shape.Ok)
        {
            throw new InvalidOperationException();
        }

        var json = EventJson.ToJsonObject(e, string.Empty, null, null, null, fullEnvelope: false);
        json.Remove("action");
        json.Remove("id");
        IncludeClear(json, "actor", scope.ActorValue);
        IncludeClear(json, "impersonator", scope.ImpersonatorValue);
        IncludeClear(json, "tenant", scope.TenantValue);
        if (context is not null && json["context"] is JsonObject contextJson)
        {
            IncludeClear(contextJson, "parentEventId", context.ParentEventIdValue);
            IncludeClear(contextJson, "ip", context.IpValue);
            IncludeClear(contextJson, "userAgent", context.UserAgentValue);
            IncludeClear(contextJson, "client", context.ClientValue);
            IncludeClear(contextJson, "geo", context.GeoValue);
        }

        return JsJson.ToUtf8(json, MaxBytes) ?? throw new InvalidOperationException();
    }

    private static void IncludeClear<T>(JsonObject json, string name, ScopeValue<T> value)
        where T : class
    {
        if (value.IsSet && value.Value is null)
        {
            json[name] = null;
        }
    }

    private static AuditScope Merge(AuditScope patch, AuditScope current)
    {
        var context = patch.Context;
        var prior = current.Context;
        var metadata = current.Metadata;
        if (metadata is null)
        {
            metadata = patch.Metadata;
        }
        else if (patch.Metadata is not null || patch.RemoveMetadataKey is not null)
        {
            metadata = MergeMetadata(patch.Metadata, metadata, remove: patch.RemoveMetadataKey);
        }

        return new AuditScope
        {
            ActorValue = patch.ActorValue.Over(current.ActorValue),
            ImpersonatorValue = patch.ImpersonatorValue.Over(current.ImpersonatorValue),
            TenantValue = patch.TenantValue.Over(current.TenantValue),
            Metadata = metadata,
            Context = context is null || prior is null ? context ?? prior : new AuditScopeContext
            {
                ParentEventIdValue = context.ParentEventIdValue.Over(prior.ParentEventIdValue),
                IpValue = context.IpValue.Over(prior.IpValue),
                UserAgentValue = context.UserAgentValue.Over(prior.UserAgentValue),
                ClientValue = context.ClientValue.Over(prior.ClientValue),
                GeoValue = context.GeoValue.Over(prior.GeoValue),
            },
        };
    }

    internal static void FillMetadata(AuditEvent auditEvent, AuditScope scope, AuditScope defaults)
    {
        if ((scope.Metadata is not null || defaults.Metadata is not null)
            && LogbirdClient.RefuseBeforeCopy(auditEvent) is null)
        {
            auditEvent.Metadata = MergeMetadata(auditEvent.MetadataOrNull, scope.Metadata, defaults.Metadata)!;
        }
    }

    private static JsonObject? MergeMetadata(JsonObject? preferred, JsonObject? fallback, JsonObject? defaults = null, string? remove = null)
    {
        if (preferred is null && fallback is null && defaults is null)
        {
            return null;
        }

        var result = new JsonObject();
        Add(defaults);
        Add(fallback, remove);
        Add(preferred);
        return result;

        void Add(JsonObject? from, string? excludedKey = null)
        {
            if (from is null)
            {
                return;
            }

            foreach (var pair in from)
            {
                if (pair.Key != excludedKey)
                {
                    result[pair.Key] = JsonTree.Clone(pair.Value);
                }
            }
        }
    }
}
