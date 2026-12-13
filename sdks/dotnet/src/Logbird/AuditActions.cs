using System;
using System.Collections.Generic;
using System.Linq;
using Logbird.Internal;

namespace Logbird;

/// <summary>Declares what an application action should carry.</summary>
public sealed class AuditActionDefinition
{
    /// <summary>Creates the definition for a stable action name, usually supplied as a string constant.</summary>
    /// <param name="action">The action name.</param>
    public AuditActionDefinition(string action) => Action = Guard.NotNull(action, nameof(action));

    /// <summary>Declares an action with at least one required target type.</summary>
    public AuditActionDefinition(string action, string requiredTarget, params string[] additionalRequiredTargets)
        : this(action)
    {
        Targets = Array.AsReadOnly<string>([Guard.NotNull(requiredTarget, nameof(requiredTarget)), .. additionalRequiredTargets]);
    }

    /// <summary>The action name.</summary>
    public string Action { get; }

    /// <summary>Target types every event should carry. Supply at least one type when setting this property.</summary>
    public IReadOnlyCollection<string>? Targets { get; init; }

    /// <summary>Additional allowed types. If neither target list is supplied, any target type is allowed.</summary>
    public IReadOnlyCollection<string>? OptionalTargets { get; init; }

    /// <summary>Whether an event should record at least one change.</summary>
    public bool Changes { get; init; }

    /// <summary>What the action means, for generated documentation.</summary>
    public string? Description { get; init; }
}

/// <summary>An immutable catalogue of the actions an application records.</summary>
public sealed class AuditActions
{
    private readonly Dictionary<string, (AuditActionDefinition Definition, HashSet<string>? Allowed)> _definitions;

    private AuditActions(AuditActionDefinition[] definitions)
    {
        _definitions = new(StringComparer.Ordinal);
        foreach (var entry in definitions)
        {
            if (entry.Targets is { Count: 0 })
            {
                throw new ArgumentException("Required targets must contain at least one type when supplied.", nameof(definitions));
            }

            var copy = new AuditActionDefinition(entry.Action)
            {
                Targets = entry.Targets is null ? null : Array.AsReadOnly(entry.Targets.ToArray()),
                OptionalTargets = entry.OptionalTargets is null ? null : Array.AsReadOnly(entry.OptionalTargets.ToArray()),
                Changes = entry.Changes,
                Description = entry.Description,
            };
            var allowed = copy.Targets is null && copy.OptionalTargets is null ? null
                : new HashSet<string>((copy.Targets ?? []).Concat(copy.OptionalTargets ?? []), StringComparer.Ordinal);
            _definitions.Add(entry.Action, (copy, allowed));
        }

        Definitions = Array.AsReadOnly(_definitions.Values.Select(entry => entry.Definition).OrderBy(entry => entry.Action, StringComparer.Ordinal).ToArray());
    }

    /// <summary>Creates an owned copy of the catalogue and its target lists.</summary>
    /// <param name="definitions">Definitions with unique action names.</param>
    public static AuditActions Define(params AuditActionDefinition[] definitions) => new(Guard.NotNull(definitions, nameof(definitions)));

    /// <summary>Definitions sorted by action name, for documentation or inspection.</summary>
    public IReadOnlyList<AuditActionDefinition> Definitions { get; }

    internal void Inspect(AuditEvent auditEvent, LogbirdClient client, string id, string action)
    {
        if (!_definitions.TryGetValue(action, out var entry))
        {
            client.Warn(id, action, "action_unknown", "Logbird recorded an action outside its catalogue.");
            return;
        }

        var (definition, allowed) = entry;
        if (allowed is not null)
        {
            var present = new HashSet<string>(StringComparer.Ordinal);
            if (auditEvent.EmitTargets)
            {
                foreach (var target in auditEvent.Targets)
                {
                    if (target?.Type is { } type)
                    {
                        present.Add(type);
                    }
                }
            }

            if (definition.Targets?.Any(type => !present.Contains(type)) == true)
            {
                client.Warn(id, action, "action_targets_missing", "Logbird recorded an action without all its declared target types.");
            }

            if (!present.IsSubsetOf(allowed))
            {
                client.Warn(id, action, "action_targets_unexpected", "Logbird recorded an action with an undeclared target type.");
            }
        }

        if (definition.Changes && (!auditEvent.EmitChanges || !auditEvent.Changes.Any(static change => change is not null)))
        {
            client.Warn(id, action, "action_changes_missing", "Logbird recorded an action without its declared changes.");
        }
    }
}
