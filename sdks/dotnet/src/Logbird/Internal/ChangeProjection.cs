using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Logbird.Internal;

internal sealed class ChangeProjection(ChangesOptions options, Func<ChangeProjection, object, ChangeProjection.Value?>? readClr)
{
    // Compare a bounded amount beyond the emitted depth so identical, moderately deeper values still compare equal.
    private const int OutputDepth = 64;
    private const int ComparisonDepth = 128;
    private const int VisitLimit = 65_536;
    private static readonly Value Null = new();
    private static readonly Value Excluded = new();
    private static readonly Value Circular = new() { Scalar = JsonValue.Create("[Circular]") };
    private readonly PathPattern[] _ignore = PathPattern.Compile(options.Ignore) ?? [];
    private readonly PathPattern[]? _only = PathPattern.Compile(options.Only);
    private readonly List<string> _path = [];
    private readonly HashSet<object> _ancestors = new(IdentityComparer.Instance);
    private readonly ComparedChanges _result = [];
    private readonly int _limit = options.Limit < 0 ? Changes.MaxChanges : Math.Min(options.Limit, Changes.MaxChanges);
    private readonly int _maxDepth = options.MaxDepth <= 0 ? 5 : Math.Min(options.MaxDepth, OutputDepth);
    private int _visits;

    public static IList<AuditChange> Compare(object? before, object? after, ChangesOptions? options, Func<ChangeProjection, object, Value?>? readClr)
    {
        try
        {
            var comparison = new ChangeProjection(options ?? new ChangesOptions(), readClr);
            var left = AsRecord(comparison.Read(before));
            comparison._visits = 0;
            var right = AsRecord(comparison.Read(after));
            comparison.Diff(left, right);
            return comparison._result;
        }
        catch (Exception)
        {
            // Options and input can contain application code. Recording a diff must not fail the application.
            return new ComparedChanges();
        }
    }

    private static Value AsRecord(Value? value) => value is { IsContainer: true } ? value : new() { Object = [] };

    private bool Selected => _only is null || (_path.Count != 0 && _only.Any(pattern => pattern.Matches(_path, allowPrefix: false)));

    private bool AllowsPath() => !_ignore.Any(pattern => pattern.Matches(_path, allowPrefix: false))
        && (_only is null || _only.Any(pattern => pattern.Matches(_path, allowPrefix: true)));

    private Value? Child(string name, Func<object?> read)
    {
        if (++_visits > VisitLimit)
        {
            return Marker("[Truncated]");
        }

        _path.Add(name);
        try
        {
            return AllowsPath() ? Read(read()) : null;
        }
        catch (Exception)
        {
            return Marker("[Unreadable]");
        }
        finally
        {
            _path.RemoveAt(_path.Count - 1);
        }
    }

    private Value? Read(object? raw)
    {
        if (_path.Count >= ComparisonDepth)
        {
            return Marker("[Truncated]");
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
                _ => readClr?.Invoke(this, raw),
            };
        }
        catch (Exception)
        {
            return Marker("[Unreadable]");
        }
        finally
        {
            _ancestors.Remove(raw);
        }
    }

    private Value? Element(JsonElement element) => element.ValueKind switch
    {
        JsonValueKind.Object => Object(element.EnumerateObject().Select(p => (p.Name, (Func<object?>)(() => p.Value)))),
        JsonValueKind.Array => Array(element.EnumerateArray()),
        JsonValueKind.Undefined => null,
        JsonValueKind.Null => Selected ? Null : null,
        _ => Selected ? Scalar(JsonNode.Parse(element.GetRawText())) : null,
    };

    private Value? Object(IEnumerable<(string Key, Func<object?> Read)> properties)
    {
        var result = new Dictionary<string, Value>(StringComparer.Ordinal);
        foreach (var (key, read) in properties)
        {
            if (Child(key, read) is { } child)
            {
                result[key] = child;
            }

            if (_visits > VisitLimit)
            {
                break;
            }
        }

        return result.Count == 0 && !Selected && _path.Count != 0 ? null : new Value { Object = result };
    }

    private Value? Array(IEnumerable array)
    {
        var result = new List<Value>();
        var index = 0;
        var anySelected = false;
        var enumerator = array.GetEnumerator();
        try
        {
            while (enumerator.MoveNext())
            {
                var child = Child(index.ToString(CultureInfo.InvariantCulture), () => enumerator.Current);
                anySelected |= child is not null;
                result.Add(child ?? Excluded);
                index++;
                if (_visits > VisitLimit)
                {
                    break;
                }
            }
        }
        finally
        {
            (enumerator as IDisposable)?.Dispose();
        }

        return !anySelected && !Selected && _path.Count != 0 ? null : new Value { Array = result };
    }

    private Value? Scalar(JsonNode? node) => Selected ? new Value { Scalar = node } : null;

    private Value? JsonValueAtPath(JsonValue value)
    {
        if (value.TryGetValue<JsonElement>(out var element))
        {
            return Element(element);
        }

        // A JsonValue can wrap a CLR object with a converter. Normalize that representation at read time.
        using var json = JsonDocument.Parse(value.ToJsonString());
        return Element(json.RootElement);
    }

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("Compares runtime CLR properties and declared JSON converters.")]
    [RequiresDynamicCode("Declared JSON converters may require dynamic code.")]
#endif
    public static Value? ReadClr(ChangeProjection projection, object value)
    {
        var type = value.GetType();
        if (type.IsDefined(typeof(JsonConverterAttribute), inherit: false))
        {
            return projection.Element(JsonSerializer.SerializeToElement(value, type));
        }

        return value switch
        {
            double number when double.IsNaN(number) || double.IsInfinity(number) => projection.Selected ? Null : null,
            float number when float.IsNaN(number) || float.IsInfinity(number) => projection.Selected ? Null : null,
            string or char or bool or byte or sbyte or short or ushort or int or uint or long or ulong or float or double or decimal
                or Guid or Uri or Enum => projection.Selected ? projection.Element(JsonSerializer.SerializeToElement(value, type)) : null,
            DateTime date => projection.Date(date.Kind == DateTimeKind.Unspecified ? DateTime.SpecifyKind(date, DateTimeKind.Utc) : date.ToUniversalTime()),
            DateTimeOffset date => projection.Date(date.UtcDateTime),
            IDictionary dictionary => projection.Object(DictionaryEntries(dictionary)),
            IEnumerable items when type.GetInterfaces().Any(static i => i.IsGenericType && i.GetGenericTypeDefinition() == typeof(IReadOnlyDictionary<,>)
                && i.GetGenericArguments()[0] == typeof(string)) => projection.Object(DictionaryEntries(items)),
            IEnumerable items => projection.Array(items),
            _ => projection.Object(Properties(value, type)),
        };
    }

    private Value? Date(DateTime utc) => Selected
        ? Scalar(JsonValue.Create(utc.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture))) : null;

    private static IEnumerable<(string, Func<object?>)> DictionaryEntries(IDictionary dictionary)
    {
        foreach (var key in dictionary.Keys)
        {
            if (key is string name)
            {
                yield return (name, () => dictionary[key]);
            }
        }
    }

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("Compares the Key and Value properties of runtime dictionary entries.")]
#endif
    private static IEnumerable<(string, Func<object?>)> DictionaryEntries(IEnumerable dictionary)
    {
        foreach (var item in dictionary)
        {
            var type = item.GetType();
            if (type.GetProperty("Key")?.GetValue(item) is string key)
            {
                yield return (key, () => type.GetProperty("Value")!.GetValue(item));
            }
        }
    }

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("Compares public properties of runtime CLR values.")]
#endif
    private static IEnumerable<(string, Func<object?>)> Properties(object value, Type type)
    {
        foreach (var property in type.GetProperties(BindingFlags.Instance | BindingFlags.Public))
        {
            if (property.GetMethod is not { IsPublic: true } || property.GetIndexParameters().Length != 0
                || property.GetCustomAttribute<JsonIgnoreAttribute>()?.Condition == JsonIgnoreCondition.Always)
            {
                continue;
            }

            var name = property.GetCustomAttribute<JsonPropertyNameAttribute>()?.Name ?? JsonNamingPolicy.CamelCase.ConvertName(property.Name);
            yield return (name, () => property.GetValue(value));
        }
    }

    private void Diff(Value? left, Value? right)
    {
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
            foreach (var pair in left)
            {
                DiffChild(pair.Key, pair.Value, Find(right, pair.Key));
            }
        }

        if (right is not null)
        {
            foreach (var pair in right)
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
        _result.Add(left is null ? AuditChange.Set(field, after)
            : right is null ? AuditChange.Removed(field, before) : new AuditChange(field, before, after));
    }

    private static bool Equal(Value? left, Value? right)
    {
        if (ReferenceEquals(left, right))
        {
            return true;
        }

        if (left is null || right is null || left.Marker || right.Marker)
        {
            return false;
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

    private static Value Marker(string label) => new() { Scalar = JsonValue.Create(label), Marker = true };

    internal sealed class Value
    {
        public JsonNode? Scalar { get; init; }
        public Dictionary<string, Value>? Object { get; init; }
        public List<Value>? Array { get; init; }
        public bool IsContainer => Object is not null || Array is not null;
        public bool Marker { get; init; }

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

            return Scalar?.DeepClone();
        }
    }

    private sealed class IdentityComparer : IEqualityComparer<object>
    {
        public static readonly IdentityComparer Instance = new();

        bool IEqualityComparer<object>.Equals(object? x, object? y) => ReferenceEquals(x, y);

        public int GetHashCode(object obj) => RuntimeHelpers.GetHashCode(obj);
    }
}
