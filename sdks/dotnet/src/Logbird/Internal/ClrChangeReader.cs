using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Numerics;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;

namespace Logbird.Internal;

/// <summary>CLR projection for the reflection overload. JSON overloads never instantiate this reader.</summary>
internal sealed class ClrChangeReader
{
    private readonly JsonSerializerOptions _json;
    private readonly HashSet<Type> _scalarEntities = [];
    private readonly Dictionary<Type, bool> _usesLazyLoading = [];
    private readonly Dictionary<JsonPropertyInfo, JsonTypeInfo> _propertySerializers = [];

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("The CLR diff uses runtime JSON metadata.")]
    [RequiresDynamicCode("Runtime JSON metadata and converters can require dynamic code.")]
#endif
    private ClrChangeReader(ChangesOptions? options, object? before, object? after)
    {
        _json = options?.JsonOptions is { } configured ? new JsonSerializerOptions(configured)
            : new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
        _json.TypeInfoResolver ??= new DefaultJsonTypeInfoResolver();
        _json.MakeReadOnly();
        NoteRootEntity(before);
        NoteRootEntity(after);
    }

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("The CLR diff uses runtime JSON metadata.")]
    [RequiresDynamicCode("Runtime JSON metadata and converters can require dynamic code.")]
#endif
    public static IList<AuditChange> Compare(object? before, object? after, ChangesOptions? options)
    {
        try
        {
            var reader = new ClrChangeReader(options, before, after);
            return ChangeProjection.Compare(before, after, options, reader.Read);
        }
        catch (Exception)
        {
            return new ComparedChanges();
        }
    }

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("The CLR diff uses runtime JSON metadata.")]
    [RequiresDynamicCode("Runtime JSON metadata and converters can require dynamic code.")]
#endif
    private ChangeProjection.Value? Read(ChangeProjection projection, object value)
    {
        var type = value.GetType();
        if (Infrastructure(type))
        {
            return null;
        }

        if (FindPropertyValues(type) is { } propertyValues)
        {
            return projection.Object(EfValues(value, propertyValues));
        }

        var info = _json.GetTypeInfo(type);
        // A converter takes precedence over reflection, including a caller-supplied converter for a named scalar.
        if ((info.Kind == JsonTypeInfoKind.None && _json.Converters.Any(converter => converter.CanConvert(type)))
            || type.IsDefined(typeof(JsonConverterAttribute), inherit: false))
        {
            return projection.Element(JsonSerializer.SerializeToElement(value, info));
        }

        return value switch
        {
            DateTime date => projection.Date(date),
            DateTimeOffset date => projection.Date(date.UtcDateTime),
            double number when double.IsNaN(number) || double.IsInfinity(number) => projection.Scalar(null),
            float number when float.IsNaN(number) || float.IsInfinity(number) => projection.Scalar(null),
            IPAddress address when info.Kind == JsonTypeInfoKind.Object => projection.Scalar(JsonValue.Create(address.ToString())),
            BigInteger number when info.Kind == JsonTypeInfoKind.Object => projection.Scalar(JsonNode.Parse(number.ToString(CultureInfo.InvariantCulture))),
            IDictionary dictionary => projection.Object(DictionaryEntries(dictionary)),
            IEnumerable items when StringDictionary(type) => projection.Object(DictionaryEntries(items)),
            IEnumerable items when info.Kind == JsonTypeInfoKind.Enumerable => projection.Array(items),
            _ when info.Kind == JsonTypeInfoKind.Object => projection.Object(Properties(value, info)),
            _ => projection.Element(JsonSerializer.SerializeToElement(value, info)),
        };
    }

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("The CLR diff checks the runtime type's dictionary interfaces.")]
#endif
    private static bool StringDictionary(Type type) => type.GetInterfaces().Any(static i => i.IsGenericType
        && (i.GetGenericTypeDefinition() == typeof(IDictionary<,>) || i.GetGenericTypeDefinition() == typeof(IReadOnlyDictionary<,>))
        && i.GetGenericArguments()[0] == typeof(string));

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
    [RequiresUnreferencedCode("The CLR diff reads Key and Value from runtime dictionary entries.")]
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
    [RequiresUnreferencedCode("The CLR diff uses runtime JSON metadata.")]
    [RequiresDynamicCode("Runtime JSON metadata and converters can require dynamic code.")]
#endif
    private IEnumerable<(string, Func<object?>)> Properties(object value, JsonTypeInfo info)
    {
        var scalarOnly = _scalarEntities.Contains(info.Type) || LazyEntity(info.Type);
        foreach (var property in info.Properties)
        {
            if (property.Get is null || Infrastructure(property.PropertyType)
                || (scalarOnly && !IsEntityScalar(property)))
            {
                continue;
            }

            if (property.IsExtensionData)
            {
                foreach (var entry in ExtensionEntries(value, property))
                {
                    yield return entry;
                }
            }
            else
            {
                yield return (property.Name, () => PropertyValue(value, property));
            }
        }
    }

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("The CLR diff uses runtime JSON metadata.")]
    [RequiresDynamicCode("Runtime JSON metadata and converters can require dynamic code.")]
#endif
    private IEnumerable<(string, Func<object?>)> ExtensionEntries(object parent, JsonPropertyInfo property)
    {
        object? data;
        try
        {
            data = PropertyValue(parent, property);
        }
        catch (Exception)
        {
            // The unreadable extension object has no known keys. Continue with the parent's other fields.
            return [];
        }

        // Extension keys belong to the parent and keep their own names, including under path filtering.
        return data switch
        {
            JsonObject node => node.Select(pair => (pair.Key, (Func<object?>)(() => pair.Value))),
            JsonElement { ValueKind: JsonValueKind.Object } json => json.EnumerateObject().Select(entry => (entry.Name, (Func<object?>)(() => entry.Value))),
            IDictionary dictionary => DictionaryEntries(dictionary),
            IEnumerable dictionary => DictionaryEntries(dictionary),
            _ => [],
        };
    }

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("The CLR diff uses runtime JSON metadata.")]
    [RequiresDynamicCode("Runtime JSON metadata and converters can require dynamic code.")]
#endif
    private object? PropertyValue(object parent, JsonPropertyInfo property)
    {
        var value = property.Get!(parent);
        if (property.ShouldSerialize is { } predicate ? !predicate(parent, value) : OmitDefault(property.PropertyType, value))
        {
            return default(JsonElement);
        }

        if (property.CustomConverter is null && property.NumberHandling is null)
        {
            return value;
        }

        if (!_propertySerializers.TryGetValue(property, out var serializer))
        {
            var local = new JsonSerializerOptions(_json);
            if (property.CustomConverter is { } converter)
            {
                local.Converters.Insert(0, converter);
            }

            if (property.NumberHandling is { } handling)
            {
                local.NumberHandling = handling;
            }

            local.MakeReadOnly();
            serializer = local.GetTypeInfo(property.PropertyType);
            _propertySerializers.Add(property, serializer);
        }

        return JsonSerializer.SerializeToElement(value, serializer);
    }

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("Default values are determined for runtime CLR types.")]
#endif
    private bool OmitDefault(Type type, object? value) => _json.DefaultIgnoreCondition switch
    {
        JsonIgnoreCondition.WhenWritingNull => value is null,
        JsonIgnoreCondition.WhenWritingDefault => value is null || (type.IsValueType && value.Equals(Activator.CreateInstance(type))),
        _ => false,
    };

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("The CLR diff inspects EF lazy loader members.")]
#endif
    private void NoteRootEntity(object? value)
    {
        if (value is not null && LazyEntity(value.GetType()))
        {
            var type = value.GetType();
            _scalarEntities.Add(type.Namespace == "Castle.Proxies" ? type.BaseType ?? type : type);
        }
    }

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("The CLR diff inspects EF lazy loader members.")]
#endif
    private bool LazyEntity(Type type)
    {
        if (!_usesLazyLoading.TryGetValue(type, out var lazy))
        {
            const BindingFlags Members = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly;
            lazy = type.Namespace == "Castle.Proxies"
                || type.GetInterfaces().Any(i => i.FullName == "Microsoft.EntityFrameworkCore.Proxies.Internal.IProxyLazyLoader");
            for (Type? current = type; !lazy && current is not null; current = current.BaseType)
            {
                lazy = current.GetProperties(Members).Any(p => IsLazyLoader(p.Name, p.PropertyType))
                    || current.GetFields(Members).Any(f => IsLazyLoader(f.Name, f.FieldType));
            }

            _usesLazyLoading.Add(type, lazy);
        }

        return lazy;
    }

    private static bool IsLazyLoader(string name, Type type) =>
        type.FullName == "Microsoft.EntityFrameworkCore.Infrastructure.ILazyLoader"
        || (typeof(Delegate).IsAssignableFrom(type) && string.Equals(name.TrimStart('_'), "lazyLoader", StringComparison.OrdinalIgnoreCase));

    private static bool IsEntityScalar(JsonPropertyInfo property)
    {
        var type = property.PropertyType;
        return type.IsValueType || type == typeof(string) || type == typeof(byte[]) || type == typeof(Uri)
            || type == typeof(IPAddress);
    }

    private static bool Infrastructure(Type type) => typeof(Delegate).IsAssignableFrom(type)
        || typeof(MemberInfo).IsAssignableFrom(type) || typeof(Assembly).IsAssignableFrom(type)
        || typeof(Module).IsAssignableFrom(type) || typeof(Stream).IsAssignableFrom(type)
        || type.FullName == "Microsoft.EntityFrameworkCore.Infrastructure.ILazyLoader";

    private static Type? FindPropertyValues(Type type)
    {
        for (Type? current = type; current is not null; current = current.BaseType)
        {
            if (current.FullName == "Microsoft.EntityFrameworkCore.ChangeTracking.PropertyValues")
            {
                return current;
            }
        }

        return null;
    }

#if NET8_0_OR_GREATER
    [RequiresUnreferencedCode("The CLR diff reads the EF PropertyValues indexer and property names.")]
#endif
    private IEnumerable<(string, Func<object?>)> EfValues(object value, Type propertyValues)
    {
        var entries = (IEnumerable)propertyValues.GetProperty("Properties")!.GetValue(value)!;
        var indexer = propertyValues.GetProperty("Item", [typeof(string)])!;
        foreach (var entry in entries)
        {
            if (entry.GetType().GetProperty("Name")?.GetValue(entry) is string name)
            {
                yield return (_json.PropertyNamingPolicy?.ConvertName(name) ?? name, () => indexer.GetValue(value, [name]));
            }
        }
    }
}
