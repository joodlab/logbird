using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Text.Json;
using System.Text.Json.Nodes;
using Logbird.Internal;

namespace Logbird;

/// <summary>Controls which values <see cref="AuditChanges"/> compares and how it reports arrays and nesting.</summary>
public sealed class ChangesOptions
{
    /// <summary>Compare arrays item by item using numeric path segments. By default arrays are recorded whole.</summary>
    public bool ArraysByIndex { get; init; }

    /// <summary>Paths to omit. A segment can contain <c>*</c> and a <c>**</c> segment matches any depth.</summary>
    public IReadOnlyCollection<string>? Ignore { get; init; }

    /// <summary>When supplied, compare only the matching paths and what is under them. Ignore still applies.</summary>
    public IReadOnlyCollection<string>? Only { get; init; }

    /// <summary>Compare deeper containers as one value once this depth is reached. Defaults to 5.</summary>
    public int MaxDepth { get; init; } = 5;

    /// <summary>JSON naming, converters and omission rules for CLR objects. The default uses camel-case property names.</summary>
    public JsonSerializerOptions? JsonOptions { get; init; }

    /// <summary>Maximum number of changes returned, capped at 256.</summary>
    public int Limit { get; init; } = AuditChanges.MaxChanges;

    /// <summary>The record both versions belong to, stated on every change returned. For events that change several records.</summary>
    public ChangeRecord? Record { get; init; }

    /// <summary>What is known about the write that saved the new version, stated on every change returned.</summary>
    public ChangeCommit? Commit { get; init; }
}

/// <summary>Produces owned before/after values for the fields of a record that changed.</summary>
public static class AuditChanges
{
    /// <summary>The server's maximum indexed changes per event.</summary>
    public const int MaxChanges = 256;

    /// <summary>
    /// Compares public properties, string-keyed dictionaries, arrays and JSON values. Property names use camel case
    /// unless overridden by JSON metadata or <see cref="ChangesOptions.JsonOptions"/>. An ignored or unselected
    /// property is never read. A declared JSON converter defines its representation. Use the JSON overloads in
    /// trimmed or Native AOT apps.
    /// </summary>
#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("Comparing CLR objects uses public properties and declared JSON converters. Use the JSON overloads in trimmed apps.")]
    [RequiresDynamicCode("Declared JSON converters may require dynamic code. Use the JSON overloads in Native AOT apps.")]
#endif
    public static IList<AuditChange> Between(object? before, object? after, ChangesOptions? options = null)
        => ClrChangeReader.Compare(before, after, options);

    /// <summary>Compares JSON objects or arrays. A missing or scalar root is treated as an empty record.</summary>
    public static IList<AuditChange> Between(JsonNode? before, JsonNode? after, ChangesOptions? options = null)
        => ChangeProjection.Compare(before, after, options, null);

    /// <summary>Compares JSON objects or arrays. A default or scalar root is treated as an empty record.</summary>
    public static IList<AuditChange> Between(JsonElement before, JsonElement after, ChangesOptions? options = null)
        => ChangeProjection.Compare(before, after, options, null);
}

internal sealed class ComparedChanges : List<AuditChange>
{
    public ComparedChanges() { }

    public ComparedChanges(ComparedChanges original) : base(original)
    {
        Omitted = original.Omitted;
        TraversalTruncated = original.TraversalTruncated;
        for (var i = 0; i < Count; i++)
        {
            this[i] = this[i]?.DeepClone()!;
        }
    }

    public int Omitted { get; set; }

    public bool TraversalTruncated { get; set; }

    public bool IsCut => Omitted > 0 || TraversalTruncated;
}
