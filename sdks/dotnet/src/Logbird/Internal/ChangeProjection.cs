using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Logbird.Internal;

internal sealed class ChangeProjection(ChangesOptions options, Func<ChangeProjection, object, ChangeProjection.Value?>? readClr)
{
    // Compare a bounded amount beyond the emitted depth so identical, moderately deeper values still compare equal.
    private const int OutputDepth = 64;
    private const int ComparisonDepth = 128;
    private const int VisitLimit = 65_536;
    private const int NestedVisitLimit = VisitLimit * 4;
    private const int EnumerationLimit = VisitLimit * 8;
    private static readonly Value Null = new();
    private static readonly Value Excluded = new();
    private static readonly Value Circular = new() { Marker = MarkerKind.Circular };
    private static readonly Value Unreadable = new() { Marker = MarkerKind.Unreadable };
    private static readonly Value Truncated = new() { Marker = MarkerKind.Truncated };
    private readonly PathPattern[] _ignore = PathPattern.Compile(options.Ignore) ?? [];
    private readonly PathPattern[]? _only = PathPattern.Compile(options.Only);
    private readonly List<string> _path = [];
    private readonly HashSet<object> _ancestors = new(IdentityComparer.Instance);
    private readonly ComparedChanges _result = [];
    private readonly int _limit = options.Limit < 0 ? AuditChanges.MaxChanges : Math.Min(options.Limit, AuditChanges.MaxChanges);
    private readonly int _maxDepth = options.MaxDepth <= 0 ? 5 : Math.Min(options.MaxDepth, OutputDepth);
    private int _subtreeVisits;
    private int _nestedVisits;
    private int _enumerated;
    private bool _subtreeExhausted;
    private bool _preserveArrayShape;

    public static IList<AuditChange> Compare(object? before, object? after, ChangesOptions? options, Func<ChangeProjection, object, Value?>? readClr)
    {
        try
        {
            if (ReferenceEquals(before, after))
            {
                return new ComparedChanges();
            }

            var comparison = new ChangeProjection(options ?? new ChangesOptions(), readClr);
            if (comparison._only is { Length: 0 })
            {
                return comparison._result;
            }

            var left = comparison.Record(before);
            var right = comparison.Record(after);
            comparison.Diff(left, right);
            if (comparison._result.IsCut)
            {
                foreach (var change in comparison._result)
                {
                    change.FromCutComparison = true;
                }
            }

            return comparison._result;
        }
        catch (Exception)
        {
            // Options and input can contain application code. Recording a diff must not fail the application.
            return new ComparedChanges();
        }
    }

    private Value Record(object? input)
    {
        _subtreeVisits = _nestedVisits = _enumerated = 0;
        _subtreeExhausted = false;
        return Read(input) is { IsContainer: true } value ? value : new Value { Object = [] };
    }

    private bool Selected => _only is null || (_path.Count != 0 && _only.Any(pattern => pattern.Matches(_path, allowPrefix: false)));

    private bool AllowsPath() => !_ignore.Any(pattern => pattern.Matches(_path, allowPrefix: false))
        && (_only is null || _only.Any(pattern => pattern.Matches(_path, allowPrefix: true)));

    private Value? Child(string name, Func<object?> read)
    {
        _path.Add(name);
        var rootChild = _path.Count == 1;
        try
        {
            if (!AllowsPath())
            {
                return null;
            }

            if (rootChild)
            {
                _subtreeVisits = 0;
            }
            else if (++_subtreeVisits > VisitLimit || ++_nestedVisits > NestedVisitLimit)
            {
                _subtreeExhausted = true;
                return MarkTruncated();
            }

            var value = Read(read());
            // The affected subtree is unknown as a whole. Continue with the other root fields.
            return rootChild && _subtreeExhausted ? Truncated : value;
        }
        catch (Exception)
        {
            return Unreadable;
        }
        finally
        {
            if (rootChild)
            {
                _subtreeExhausted = false;
            }

            _path.RemoveAt(_path.Count - 1);
        }
    }

    private bool CanEnumerate()
    {
        if (++_enumerated <= EnumerationLimit)
        {
            return true;
        }

        _ = MarkTruncated();
        return false;
    }

    private Value MarkTruncated()
    {
        _result.TraversalTruncated = true;
        return Truncated;
    }

    private Value? Read(object? raw)
    {
        if (_path.Count >= ComparisonDepth)
        {
            return MarkTruncated();
        }

        if (raw is null)
        {
            return Selected ? Null : null;
        }

        if (!_ancestors.Add(raw))
        {
            return Circular;
        }

        try
        {
            return raw switch
            {
                JsonObject obj => Object(obj.Select(pair => (pair.Key, (Func<object?>)(() => pair.Value)))),
                JsonArray array => Array(array),
                JsonValue value => JsonValueAtPath(value),
                JsonElement element => Element(element),
                JsonDocument document => Element(document.RootElement),
                _ => readClr?.Invoke(this, raw),
            };
        }
        catch (Exception)
        {
            return Unreadable;
        }
        finally
        {
            _ancestors.Remove(raw);
        }
    }

    internal Value? Element(JsonElement element) => element.ValueKind switch
    {
        JsonValueKind.Object => Object(element.EnumerateObject().Select(p => (p.Name, (Func<object?>)(() => p.Value)))),
        JsonValueKind.Array => Array(element.EnumerateArray()),
        JsonValueKind.Undefined => null,
        JsonValueKind.Null => Selected ? Null : null,
        _ => Selected ? Scalar(JsonNode.Parse(element.GetRawText())) : null,
    };

    internal Value? Object(IEnumerable<(string Key, Func<object?> Read)> properties)
    {
        var result = new Dictionary<string, Value>(StringComparer.Ordinal);
        foreach (var (key, read) in properties)
        {
            if (!CanEnumerate())
            {
                if (_path.Count != 0)
                {
                    return Truncated;
                }

                break;
            }

            if (Child(key, read) is { } child)
            {
                result[key] = child;
            }

            if (_subtreeExhausted)
            {
                break;
            }
        }

        return result.Count == 0 && !Selected && !_preserveArrayShape && _path.Count != 0 ? null : new Value { Object = result };
    }

    internal Value? Array(IEnumerable array)
    {
        var result = new List<Value>();
        var index = 0;
        var anySelected = false;
        var enumerator = array.GetEnumerator();
        var priorShape = _preserveArrayShape;
        var preserveShape = priorShape || (_path.Count != 0 && (!options.ArraysByIndex || _path.Count >= _maxDepth));
        _preserveArrayShape = preserveShape;
        try
        {
            while (enumerator.MoveNext())
            {
                if (!CanEnumerate())
                {
                    if (_path.Count != 0)
                    {
                        return Truncated;
                    }

                    break;
                }

                var child = Child(index.ToString(CultureInfo.InvariantCulture), () => enumerator.Current);
                anySelected |= child is not null;
                result.Add(child ?? Excluded);
                index++;
                if (_subtreeExhausted)
                {
                    break;
                }
            }
        }
        finally
        {
            _preserveArrayShape = priorShape;
            (enumerator as IDisposable)?.Dispose();
        }

        return !anySelected && !Selected && !preserveShape && _path.Count != 0 ? null : new Value { Array = result };
    }

    internal Value? Scalar(JsonNode? node) => Selected ? new Value { Scalar = node } : null;

    private Value? JsonValueAtPath(JsonValue value)
    {
        if (value.TryGetValue<JsonElement>(out var element))
        {
            return Element(element);
        }

        if (value.TryGetValue<DateTimeOffset>(out var offset))
        {
            return Date(offset.UtcDateTime);
        }

        if (value.TryGetValue<DateTime>(out var date))
        {
            return Date(date);
        }

        // A JsonValue can wrap a CLR object with a converter. Normalize that representation at read time.
        using var json = JsonDocument.Parse(value.ToJsonString());
        return Element(json.RootElement);
    }

    internal Value? Date(DateTime date)
    {
        var utc = date.Kind == DateTimeKind.Unspecified ? DateTime.SpecifyKind(date, DateTimeKind.Utc) : date.ToUniversalTime();
        return Scalar(JsonValue.Create(utc.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture)));
    }

    private void Diff(Value? left, Value? right)
    {
        // An exhausted ancestor tells us nothing about the selected descendants on either side.
        if ((left == Truncated || right == Truncated) && !Selected)
        {
            return;
        }

        if (Equal(left, right))
        {
            return;
        }

        var root = _path.Count == 0;
        var byIndex = root || options.ArraysByIndex;
        var canDescend = _path.Count < _maxDepth;
        var hasObject = left?.Object is not null || right?.Object is not null;
        var hasArray = left?.Array is not null || right?.Array is not null;
        if (canDescend && hasObject && (left is null || left.Object is not null) && (right is null || right.Object is not null))
        {
            if (root || (left?.Object?.Count ?? 0) + (right?.Object?.Count ?? 0) > 0)
            {
                DiffObject(left?.Object, right?.Object);
                return;
            }
        }
        else if (canDescend && hasArray && byIndex && (left is null || left.Array is not null) && (right is null || right.Array is not null))
        {
            var size = Math.Max(left?.Array?.Count ?? 0, right?.Array?.Count ?? 0);
            if (root || size > 0)
            {
                for (var i = 0; i < size; i++)
                {
                    DiffChild(i.ToString(CultureInfo.InvariantCulture), Item(left?.Array, i), Item(right?.Array, i));
                }

                return;
            }
        }

        if (root)
        {
            // A root can be an object or an array. Compare unlike root containers as fields.
            DiffObject(Fields(left), Fields(right));
        }
        else
        {
            Emit(left, right);
        }
    }

    private void DiffObject(Dictionary<string, Value>? left, Dictionary<string, Value>? right)
    {
        if (left is not null)
        {
            foreach (var pair in JsJson.JavaScriptOrder(left))
            {
                DiffChild(pair.Key, pair.Value, Find(right, pair.Key));
            }
        }

        if (right is not null)
        {
            foreach (var pair in JsJson.JavaScriptOrder(right))
            {
                if (left?.ContainsKey(pair.Key) != true)
                {
                    DiffChild(pair.Key, null, pair.Value);
                }
            }
        }
    }

    private static Value? Find(Dictionary<string, Value>? entries, string name)
        => entries is not null && entries.TryGetValue(name, out var value) ? value : null;

    private static Value? Item(List<Value>? entries, int index)
        => entries is not null && index < entries.Count && entries[index] != Excluded ? entries[index] : null;

    private static Dictionary<string, Value>? Fields(Value? value)
        => value?.Array?.Select((item, index) => (item, index)).Where(p => p.item != Excluded)
            .ToDictionary(p => p.index.ToString(CultureInfo.InvariantCulture), p => p.item, StringComparer.Ordinal)
            ?? value?.Object;

    private void DiffChild(string key, Value? left, Value? right)
    {
        if (key.Length == 0 && _path.Count == 0)
        {
            return;
        }

        _path.Add(key);
        Diff(left, right);
        _path.RemoveAt(_path.Count - 1);
    }

    private void Emit(Value? left, Value? right)
    {
        if (_result.Count >= _limit)
        {
            _result.Omitted++;
            return;
        }

        var field = string.Join(".", _path);
        var before = left?.ToJson(_path.Count);
        var after = right?.ToJson(_path.Count);
        var change = left is null ? AuditChange.Set(field, after)
            : right is null ? AuditChange.Removed(field, before) : new AuditChange(field, before, after);
        _result.Add(options.Record is null && options.Commit is null ? change : change.AttributedTo(options.Record, options.Commit));
    }

    private static bool Equal(Value? left, Value? right)
    {
        if (ReferenceEquals(left, right))
        {
            return true;
        }

        if (left is null || right is null)
        {
            return false;
        }

        if (left.Marker != MarkerKind.None || right.Marker != MarkerKind.None)
        {
            return left.Marker == right.Marker;
        }

        if (left.Object is { } obj)
        {
            return right.Object?.Count == obj.Count && obj.All(pair => Equal(pair.Value, Find(right.Object, pair.Key)));
        }

        if (left.Array is { } array)
        {
            if (right.Array?.Count != array.Count)
            {
                return false;
            }

            for (var i = 0; i < array.Count; i++)
            {
                if (!Equal(array[i], right.Array[i]))
                {
                    return false;
                }
            }

            return true;
        }

        return !right.IsContainer && JsonNode.DeepEquals(left.Scalar, right.Scalar);
    }

    internal enum MarkerKind { None, Circular, Unreadable, Truncated }

    internal sealed class Value
    {
        public JsonNode? Scalar { get; init; }
        public Dictionary<string, Value>? Object { get; init; }
        public List<Value>? Array { get; init; }
        public bool IsContainer => Object is not null || Array is not null;
        public MarkerKind Marker { get; init; }

        public JsonNode? ToJson(int depth)
        {
            if (depth >= OutputDepth && IsContainer)
            {
                return JsonValue.Create("[Truncated]");
            }

            if (Object is not null)
            {
                var copy = new JsonObject();
                foreach (var pair in Object)
                {
                    copy[pair.Key] = pair.Value.ToJson(depth + 1);
                }

                return copy;
            }

            if (Array is not null)
            {
                var copy = new JsonArray();
                foreach (var item in Array)
                {
                    copy.Add(item.ToJson(depth + 1));
                }

                return copy;
            }

            return Marker switch
            {
                MarkerKind.Circular => JsonValue.Create("[Circular]"),
                MarkerKind.Unreadable => JsonValue.Create("[Unreadable]"),
                MarkerKind.Truncated => JsonValue.Create("[Truncated]"),
                _ => Scalar?.DeepClone(),
            };
        }
    }

    private sealed class IdentityComparer : IEqualityComparer<object>
    {
        public static readonly IdentityComparer Instance = new();

        bool IEqualityComparer<object>.Equals(object? x, object? y) => ReferenceEquals(x, y);

        public int GetHashCode(object obj) => RuntimeHelpers.GetHashCode(obj);
    }
}
