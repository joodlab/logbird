using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Logbird.Internal;

namespace Logbird;

/// <summary>Built-in detectors for secret and personal data in string values.</summary>
[Flags]
public enum ValueDetectors
{
    /// <summary>Run no built-in detectors.</summary>
    None = 0,
    /// <summary>Mask strings shaped like JSON Web Tokens.</summary>
    Jwt = 1 << 0,
    /// <summary>Mask Bearer and Basic credentials.</summary>
    Authorization = 1 << 1,
    /// <summary>Mask complete PEM private-key blocks.</summary>
    PrivateKey = 1 << 2,
    /// <summary>Mask passwords in URL userinfo.</summary>
    UrlCredentials = 1 << 3,
    /// <summary>Mask keys matching known provider formats.</summary>
    ApiKey = 1 << 4,
    /// <summary>Mask Luhn-valid card numbers, keeping the last four digits.</summary>
    PaymentCard = 1 << 5,
    /// <summary>Mask email addresses.</summary>
    Email = 1 << 6,
    /// <summary>Mask international phone numbers with a leading plus.</summary>
    Phone = 1 << 7,
    /// <summary>Mask IBANs that pass their checksum.</summary>
    Iban = 1 << 8,
    /// <summary>Mask the first three octets of IPv4 addresses.</summary>
    Ipv4 = 1 << 9,
    /// <summary>All secret detectors, enabled by default.</summary>
    Secrets = Jwt | Authorization | PrivateKey | UrlCredentials | ApiKey | PaymentCard,
    /// <summary>All opt-in personal data detectors.</summary>
    Pii = Email | Phone | Iban | Ipv4,
}

/// <summary>
/// Controls how secrets are removed before an event leaves your process. Enabled by default with
/// <see cref="Redactor.DefaultSecretKeys"/>, which matches passwords, secrets, tokens, one-time codes, API keys,
/// authorization headers, cookies, credentials and private keys.
/// </summary>
/// <remarks>
/// <para>
/// A key matches when the pattern matches any part of it: the default redacts <c>tokenCount</c> and <c>secretary</c> as
/// well as <c>token</c> and <c>secret</c>. Anchor a pattern of your own (<c>^name$</c>) to match whole keys only. A
/// matching key keeps its name and its value becomes <see cref="Replacement"/>, at any depth (actor, targets, context,
/// metadata). For a change whose <c>field</c> matches <see cref="ChangeFields"/>, the recorded before and after values are
/// replaced.
/// </para>
/// <para>
/// Identity is never redacted: the top-level <c>id</c> and <c>action</c>, and <see cref="Redactor.IdentifierFields"/>.
/// A pattern that matches a party's own key (<c>actor</c>, <c>impersonator</c>, <c>executor</c>, <c>tenant</c> or
/// <c>targets</c>) redacts every other field of that party (its name, email and any extra field) and keeps its
/// identifier fields; a party object is never replaced as a whole (one that is not an object is replaced like any other
/// value); so does a pattern matching a target's index. A change's
/// values are replaced when its <c>field</c> is a string <see cref="ChangeFields"/> matches.
/// </para>
/// <para>
/// The TypeScript SDK's <c>redact()</c> follows the same rules, checked against one shared fixture: with the default
/// pattern, and names added with <see cref="AddKeys"/>, both redact exactly the same keys. A pattern of your own runs on
/// each platform's regular-expression engine, which can differ at the edges (in .NET, <c>$</c> also matches before a
/// final line feed, so use <c>\z</c> for "end of key"; case-insensitive options fold case differently), so keep custom
/// patterns to what means the same in both. <see cref="Redactor.Redact"/> accepts event JSON up to 1,008 levels deep.
/// </para>
/// <para>
/// Use <see cref="AddPaths"/> to force redaction at exact locations and <see cref="KeepPaths"/> to exempt an exact
/// location from its own key match and value scans. Surviving string values are scanned for secrets. The direct
/// context correlation IDs are protected like party identifiers. Enable personal data with <see cref="EnableValueDetectors"/>.
/// </para>
/// </remarks>
public sealed class RedactionOptions
{
    /// <summary>Whether redaction runs. Defaults to <see langword="true"/>.</summary>
    public bool Enabled { get; set; } = true;

    private readonly List<string> _added = [];
    private readonly List<string> _paths = [];
    private readonly List<string> _keptPaths = [];
    private readonly List<(Regex Pattern, string? Replacement)> _valuePatterns = [];

    /// <summary>
    /// Object keys whose values are replaced, matched as substrings (see the remarks). Defaults to
    /// <see cref="Redactor.DefaultSecretKeys"/>. A pattern of your own is matched with the options you give it; the default
    /// ignores only ASCII letter case, as JavaScript's <c>/i</c> does here. Names added with <see cref="AddKeys"/> are
    /// matched in addition to this pattern, separately from it, so replacing it keeps them.
    /// </summary>
    public Regex Keys { get; set; } = Redactor.DefaultSecretKeys;

    /// <summary>
    /// The names <see cref="AddKeys"/> added, in order. A key is redacted when <see cref="Keys"/> or any of these names
    /// matches it.
    /// </summary>
    public IReadOnlyList<string> AddedKeys => Internal.ReadOnly.List(_added);

    /// <summary>
    /// Change fields whose before and after values are replaced. Defaults to <see cref="Keys"/> together with
    /// <see cref="AddedKeys"/>, applied to the full field name and each dot-separated segment.
    /// </summary>
    public Regex? ChangeFields { get; set; }

    /// <summary>The replacement value. Defaults to <c>[redacted]</c>.</summary>
    public string Replacement { get; set; } = Redactor.DefaultReplacement;

    /// <summary>Whether string values are scanned. Defaults to <see langword="true"/>.</summary>
    public bool ScanValues { get; set; } = true;

    /// <summary>The enabled built-in detectors, defaulting to <see cref="ValueDetectors.Secrets"/>.</summary>
    public ValueDetectors BuiltInValueDetectors { get; private set; } = ValueDetectors.Secrets;

    /// <summary>Adds built-in detectors to the current selection.</summary>
    /// <param name="detectors">The detectors to enable, for example <see cref="ValueDetectors.Email"/>.</param>
    /// <returns>These options.</returns>
    public RedactionOptions EnableValueDetectors(ValueDetectors detectors)
    {
        BuiltInValueDetectors |= detectors;
        return this;
    }

    /// <summary>Removes built-in detectors from the current selection.</summary>
    /// <param name="detectors">The detectors to disable.</param>
    /// <returns>These options.</returns>
    public RedactionOptions DisableValueDetectors(ValueDetectors detectors)
    {
        BuiltInValueDetectors &= ~detectors;
        return this;
    }

    /// <summary>
    /// Adds a trusted value pattern. Every non-empty match is replaced, in registration order after the built-ins.
    /// The \d, \w and \s shorthand classes and their complements use ASCII. Replacement text is literal and
    /// defaults to <see cref="Replacement"/>. Use bounded-time patterns.
    /// </summary>
    /// <param name="pattern">Regular expression to run on string values of up to 65,536 UTF-16 code units.</param>
    /// <param name="replacement">Optional literal replacement for matches of this pattern.</param>
    /// <returns>These options.</returns>
    public RedactionOptions AddValuePattern(Regex pattern, string? replacement = null)
    {
        _valuePatterns.Add((Guard.NotNull(pattern, nameof(pattern)), replacement));
        return this;
    }

    /// <summary>
    /// Adds key names to redact as well as <see cref="Keys"/>, for example <c>AddKeys("email", "phone")</c>. Names are
    /// matched as substrings, ignoring ASCII letter case only, like the default pattern (<c>Email</c> matches; a key
    /// spelled with a look-alike such as U+212A KELVIN SIGN does not, as in the TypeScript SDK). They are matched apart
    /// from <see cref="Keys"/>, which is left as it is, so nothing in that pattern (its options, an inline option or a
    /// trailing comment) changes how they match, and they do not change how it matches.
    /// </summary>
    /// <param name="names">Plain key names; they are escaped, not treated as patterns.</param>
    /// <returns>These options.</returns>
    public RedactionOptions AddKeys(params string[] names)
    {
        Guard.NotNull(names, nameof(names));
        foreach (var name in names)
        {
            Guard.NotNull(name, nameof(names));
        }

        _added.AddRange(names);
        return this;
    }

    /// <summary>The exact redaction paths added with <see cref="AddPaths"/>, in order.</summary>
    public IReadOnlyList<string> Paths => Internal.ReadOnly.List(_paths);

    /// <summary>The exact key-match exemptions added with <see cref="KeepPaths"/>, in order.</summary>
    public IReadOnlyList<string> KeptPaths => Internal.ReadOnly.List(_keptPaths);

    /// <summary>
    /// Redacts existing locations in the outgoing event. Paths have case-sensitive dot-separated segments.
    /// A whole <c>*</c> segment matches one object key or array index. Escape a literal dot, star or backslash with a
    /// backslash. Identifier fields are preserved even when a path matches.
    /// </summary>
    /// <param name="paths">Paths relative to the event root, for example <c>metadata.guest.email</c>.</param>
    /// <returns>These options.</returns>
    public RedactionOptions AddPaths(params string[] paths)
    {
        _paths.AddRange(Guard.NotNull(paths, nameof(paths)));
        return this;
    }

    /// <summary>
    /// Exempts exact paths from their own key match and value scans. Descendants still get checked. An explicit redaction path,
    /// matching change field or whole-party match takes precedence over an exemption at a child field.
    /// </summary>
    /// <param name="paths">Paths relative to the event root, using the syntax of <see cref="AddPaths"/>.</param>
    /// <returns>These options.</returns>
    public RedactionOptions KeepPaths(params string[] paths)
    {
        _keptPaths.AddRange(Guard.NotNull(paths, nameof(paths)));
        return this;
    }

    /// <summary>Creates a redactor that snapshots these options, or returns null when redaction is disabled.</summary>
    public Redactor? CreateRedactor()
    {
        var paths = RedactionPath.Compile(_paths, _keptPaths, out var identifiersMatched);
        if (!Enabled) return null;
        var values = ScanValues && (BuiltInValueDetectors != ValueDetectors.None || _valuePatterns.Count > 0)
            ? new ValueRedaction(BuiltInValueDetectors, _valuePatterns.Select(item => (item.Pattern, item.Replacement ?? Replacement)).ToArray(), Replacement)
            : null;
        return new Redactor(Keys, ChangeFields, Replacement, AddedPattern(), paths, identifiersMatched, values);
    }

    /// <summary>The added names as one pattern of their own, with the timeout of <see cref="Keys"/>; null when there are none.</summary>
    private Regex? AddedPattern()
        => _added.Count == 0
            ? null
            : new Regex(string.Join("|", _added.Select(Redactor.AsciiCaseless)), RegexOptions.CultureInvariant, Keys.MatchTimeout);
}

/// <summary>
/// Removes secrets from event JSON. The same rules as the TypeScript SDK's <c>redact()</c>, checked against one shared
/// fixture: works on a deep copy, keeps keys, replaces values whose key matches, replaces present before/after values of
/// matching change fields, and never redacts identity (see <see cref="RedactionOptions"/>).
/// </summary>
public sealed class Redactor
{
    /// <summary>The default replacement value.</summary>
    public const string DefaultReplacement = "[redacted]";

    /// <summary>
    /// The default secret key pattern: the TypeScript SDK's <c>DEFAULT_SECRET_KEYS</c>
    /// (<c>passw(or)?d|secret|token|otp|api[-_]?key|authorization|cookie|credential|private[-_]?key</c>, flag <c>i</c>), with each
    /// ASCII letter written as both its cases (<c>[pP][aA]…</c>) instead of a case-insensitive option. So it matches exactly
    /// the keys JavaScript's <c>/i</c> does, on every .NET runtime: ASCII case is ignored, and a look-alike such as U+212A
    /// KELVIN SIGN or U+017F LONG S is not taken for a letter of the pattern.
    /// </summary>
    public static readonly Regex DefaultSecretKeys = new(
        AsciiCaselessPattern("passw(or)?d|secret|token|otp|api[-_]?key|authorization|cookie|credential|private[-_]?key"),
        RegexOptions.CultureInvariant);

    /// <summary>A pattern's ASCII letters written as both cases; its other characters are kept (they are syntax here).</summary>
    private static string AsciiCaselessPattern(string pattern)
    {
        var text = new System.Text.StringBuilder(pattern.Length * 4);
        foreach (var c in pattern)
        {
            text.Append(c is (>= 'a' and <= 'z') or (>= 'A' and <= 'Z') ? Letter(c) : c.ToString());
        }

        return text.ToString();
    }

    /// <summary>A plain name as a pattern: ASCII letters match either case, everything else literally.</summary>
    internal static string AsciiCaseless(string name)
    {
        Guard.NotNull(name, nameof(name));
        var text = new System.Text.StringBuilder(name.Length * 4);
        foreach (var c in name)
        {
            text.Append(c is (>= 'a' and <= 'z') or (>= 'A' and <= 'Z') ? Letter(c) : Regex.Escape(c.ToString()));
        }

        return text.ToString();
    }

    private static string Letter(char c) => "[" + char.ToLowerInvariant(c) + char.ToUpperInvariant(c) + "]";

    private readonly Regex _keys;
    private readonly Regex? _added;
    private readonly Regex? _changeFields;
    private readonly string _replacement;
    private readonly IReadOnlyList<RedactionPath>? _paths;
    private readonly IReadOnlyList<string> _pathIdentifiersMatched = Array.Empty<string>();
    private readonly ValueRedaction? _values;

    /// <summary>Creates a redactor with default secret value scanning enabled.</summary>
    /// <param name="keys">Key pattern; defaults to <see cref="DefaultSecretKeys"/>.</param>
    /// <param name="changeFields">Change field pattern; defaults to <paramref name="keys"/>.</param>
    /// <param name="replacement">Replacement value; defaults to <c>[redacted]</c>.</param>
    public Redactor(Regex? keys = null, Regex? changeFields = null, string? replacement = null)
        : this(keys, changeFields, replacement, scanValues: true) { }

    /// <summary>Creates a redactor with configurable secret value scanning.</summary>
    /// <param name="keys">Key pattern; defaults to <see cref="DefaultSecretKeys"/>.</param>
    /// <param name="changeFields">Change field pattern; defaults to <paramref name="keys"/>.</param>
    /// <param name="replacement">Replacement value; defaults to <see cref="DefaultReplacement"/>.</param>
    /// <param name="scanValues">Whether to run the default secret value detectors.</param>
    public Redactor(Regex? keys, Regex? changeFields, string? replacement, bool scanValues)
        : this(keys, changeFields, replacement, null, null, Array.Empty<string>(),
            scanValues ? new ValueRedaction(ValueDetectors.Secrets, [], replacement ?? DefaultReplacement) : null) { }

    internal Redactor(
        Regex? keys,
        Regex? changeFields,
        string? replacement,
        Regex? added,
        IReadOnlyList<RedactionPath>? paths,
        IReadOnlyList<string> pathIdentifiersMatched,
        ValueRedaction? values)
    {
        _keys = keys ?? DefaultSecretKeys;
        _changeFields = changeFields;
        _replacement = replacement ?? DefaultReplacement;
        _added = added;
        _paths = paths;
        _pathIdentifiersMatched = pathIdentifiersMatched;
        _values = values;
    }

    internal bool IsKey(string key) => _keys.IsMatch(key) || (_added?.IsMatch(key) ?? false);

    private bool IsChangeField(string field)
        => _changeFields?.IsMatch(field) ?? (IsKey(field) || (field.AsSpan().IndexOf('.') >= 0 && field.Split('.').Any(IsKey)));

    /// <summary>Returns a redacted deep copy of an event JSON object. The input is not changed.</summary>
    /// <param name="eventJson">The event as JSON.</param>
    /// <remarks>
    /// Change discovery honors a caller-supplied object's key comparer. A case-insensitive object can expose
    /// <c>Changes</c> as <c>changes</c>; the typed client emits <c>changes</c>.
    /// </remarks>
    /// <exception cref="ArgumentException">
    /// The JSON nests deeper than 1,008 levels (1,000 inside metadata, plus the event envelope) or an identifier is a JSON container.
    /// </exception>
    public JsonObject Redact(JsonObject eventJson)
    {
        if (JsonSize.Exceeds(Guard.NotNull(eventJson, nameof(eventJson)), JsonSize.MaxEventJson))
        {
            throw new ArgumentException($"The event JSON nests deeper than {JsonSize.MaxEventJson} levels.", nameof(eventJson));
        }

        var copy = (JsonObject)JsonTree.Clone(eventJson)!;
        RedactInPlace(copy);
        return copy;
    }

    /// <summary>
    /// Fields that identify and classify the parties and each change's record and commit. They are never redacted, whatever the pattern: a redacted id would
    /// merge every identity into one, and an executor's attempt must stay a number. To pseudonymise an id, transform it
    /// before recording.
    /// </summary>
    public static IReadOnlyList<string> IdentifierFields { get; } =
        ["actor.type", "actor.id", "impersonator.id", "executor.type", "executor.id", "executor.jobId", "executor.attempt", "tenant.id", "targets[].type", "targets[].id",
         "changes[].record.type", "changes[].record.id", "changes[].record.version", "changes[].commit.state", "changes[].commit.id"];

    // The names of the fields never redacted (identifier fields and the event's action), checked at startup: a pattern
    // matching one is reported once.
    internal static readonly IReadOnlyList<string> CorrelationFields = ["operationId", "parentEventId", "requestId", "traceId"];
    private static readonly string[] StructuralKeys = ["id", "action", "type", "jobId", "attempt", .. CorrelationFields];

    /// <summary>The identifier-related keys this redactor's patterns would match (they are exempt from redaction).</summary>
    internal List<string> IdentifierFieldsMatched()
    {
        var matched = new List<string>();
        foreach (var key in StructuralKeys)
        {
            try
            {
                if (IsKey(key))
                {
                    matched.Add(key);
                }
            }
            catch (RegexMatchTimeoutException)
            {
                // A pattern that times out on a field name is reported as matching; startup must not fail.
                matched.Add(key);
            }
        }

        matched.AddRange(_pathIdentifiersMatched.Where(field => !matched.Contains(field)));
        return matched;
    }

    internal void RedactInPlace(JsonObject copy)
    {
        HashSet<JsonNode>? replaced = null;
        if (copy["changes"] is JsonArray changes)
        {
            foreach (var item in changes)
            {
                // Only an object entry whose field is a string is matched; any other shape is left to the walk.
                if (item is not JsonObject change || !IsText(change["field"], out var field) || !IsChangeField(field))
                {
                    continue;
                }

                ReplaceChangeValue(change, "before");
                ReplaceChangeValue(change, "after");
            }
        }

        Walk(copy, replaced);

        void ReplaceChangeValue(JsonObject change, string key)
        {
            if (!change.ContainsKey(key)) return;
            var masked = JsonValue.Create(_replacement)!;
            change[key] = masked;
            if (_values is not null) (replaced ??= []).Add(masked);
        }
    }

    private enum Level
    {
        Nested,
        Top,
        Actor,
        Impersonator,
        Executor,
        Tenant,
        Targets,
        Target,
        Changes,
        Change,
        Record,
        Commit,
        Context,
    }

    /// <summary>Whether <paramref name="key"/> is an identifier field of a party at <paramref name="level"/>.</summary>
    private static bool IsIdentity(Level level, string key) => level switch
    {
        Level.Top => key is "id" or "action",
        Level.Actor => key is "id" or "type",
        Level.Impersonator or Level.Tenant => key == "id",
        Level.Executor => key is "id" or "type" or "jobId" or "attempt",
        Level.Target => key is "id" or "type",
        Level.Record => key is "type" or "id" or "version",
        Level.Commit => key is "state" or "id",
        Level.Context => CorrelationFields.Contains(key),
        _ => false,
    };

    private static Level ProtectedObjectLevel(Level level, string key) => (level, key) switch
    {
        (Level.Top, "actor") => Level.Actor,
        (Level.Top, "impersonator") => Level.Impersonator,
        (Level.Top, "executor") => Level.Executor,
        (Level.Top, "tenant") => Level.Tenant,
        (Level.Top, "targets") => Level.Targets,
        (Level.Top, "context") => Level.Context,
        (Level.Change, "record") => Level.Record,
        (Level.Change, "commit") => Level.Commit,
        _ => Level.Nested,
    };

    private bool Matches(string key, IReadOnlyList<RedactionPath>? paths, bool kept)
        => paths?.Any(path => path.Redact) == true || (!kept && IsKey(key));

    /// <summary>
    /// Replaces matching values without recursion. Each pending node carries the path branches for its location,
    /// so a key can match a literal branch, a wildcard branch, or both.
    /// </summary>
    private void Walk(JsonObject root, HashSet<JsonNode>? replaced)
    {
        // Whole: a protected object's path or key matched, so replace its non-identifier fields.
        var pending = new Stack<(JsonNode? Node, Level Level, bool Whole, IReadOnlyList<RedactionPath>? Paths)>();
        pending.Push((root, Level.Top, false, _paths));
        while (pending.Count > 0)
        {
            var (node, level, whole, paths) = pending.Pop();
            switch (node)
            {
                case JsonObject obj:
                    foreach (var key in obj.Select(pair => pair.Key).ToList())
                    {
                        // Event identity and the parties' identifier fields are structural: never replaced.
                        if (IsIdentity(level, key))
                        {
                            if (obj[key] is JsonObject or JsonArray)
                            {
                                throw new ArgumentException("An identifier must serialize to a scalar.");
                            }

                            continue;
                        }

                        if (whole)
                        {
                            obj[key] = _replacement;
                            continue;
                        }

                        var protectedLevel = ProtectedObjectLevel(level, key);
                        var childPaths = RedactionPath.Children(paths, key);
                        var kept = childPaths?.Any(path => path.Keep) == true;
                        var matched = Matches(key, childPaths, kept);
                        var value = obj[key];
                        if (protectedLevel != Level.Nested && (protectedLevel == Level.Targets ? value is JsonArray : value is JsonObject))
                        {
                            // A whole-object match keeps structural identifiers and redacts the other fields.
                            pending.Push((value, protectedLevel, matched, childPaths));
                        }
                        else if (matched)
                        {
                            obj[key] = _replacement;
                        }
                        else if (value is JsonValue)
                        {
                            if (!kept && ScanValue(value) is { } scanned) obj[key] = scanned;
                        }
                        else
                        {
                            var changes = level == Level.Top && key == "changes" && value is JsonArray;
                            pending.Push((value, changes ? Level.Changes : Level.Nested, false, childPaths));
                        }
                    }

                    break;
                case JsonArray array:
                    // JavaScript walks arrays by index keys ("0", "1", ...); match them the same way. Target entries are
                    // parties: never replaced as a whole, and their type and id are kept; a pattern matching an entry's
                    // index (or the targets key) redacts the entry's other fields, and a scalar entry is replaced.
                    for (var i = 0; i < array.Count; i++)
                    {
                        var key = i.ToString(CultureInfo.InvariantCulture);
                        var childPaths = RedactionPath.Children(paths, key);
                        var kept = childPaths?.Any(path => path.Keep) == true;
                        var matched = whole || Matches(key, childPaths, kept);
                        var value = array[i];
                        if (level == Level.Targets && value is JsonObject)
                        {
                            pending.Push((value, Level.Target, matched, childPaths));
                        }
                        else if (matched)
                        {
                            array[i] = _replacement;
                        }
                        else if (value is JsonValue)
                        {
                            if (!kept && ScanValue(value) is { } scanned) array[i] = scanned;
                        }
                        else
                        {
                            var change = level == Level.Changes && value is JsonObject;
                            pending.Push((value, change ? Level.Change : Level.Nested, false, childPaths));
                        }
                    }

                    break;
            }
        }

        string? ScanValue(JsonNode value)
        {
            if (_values is null || replaced?.Contains(value) == true || !IsText(value, out var text)) return null;
            var scanned = _values.Scan(text);
            return scanned == text ? null : scanned;
        }
    }

    private static bool IsText(JsonNode? field, out string text)
    {
        if (field is JsonValue value)
        {
            if (JsJson.TryGetString(value, out text))
            {
                return true;
            }

            // A caller-built JsonValue can serialize as a string without containing a CLR string (for example, char).
            if (value.GetValueKind() == JsonValueKind.String && JsonNode.Parse(value.ToJsonString()) is JsonValue serialized)
            {
                return JsJson.TryGetString(serialized, out text);
            }
        }

        text = string.Empty;
        return false;
    }
}
