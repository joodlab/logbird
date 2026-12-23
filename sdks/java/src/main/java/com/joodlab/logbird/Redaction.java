package com.joodlab.logbird;

import java.util.Arrays;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;
import tools.jackson.databind.node.StringNode;

/**
 * Removes secrets from an event before it is stored or sent. Follows the default rules of the TypeScript and .NET SDKs:
 * values under keys that look secret, both values of a change to such a field, and secrets recognized inside text
 * (credentials, tokens, private keys, payment cards). Ids are kept, whatever the rules. Names, emails, phone numbers and
 * IP addresses are kept unless you add their keys.
 */
public final class Redaction {
    static final String REPLACEMENT = "[redacted]";

    private static final String SECRET_KEYS =
            "passw(or)?d|secret|token|otp|api[-_]?key|authorization|cookie|credential|private[-_]?key";
    /** The fields of each object that identify something. Losing one would merge different people or records. */
    private static final Map<String, Set<String>> IDENTIFIERS = Map.of(
            "event", Set.of("id", "action"),
            "actor", Set.of("id", "type"),
            "impersonator", Set.of("id"),
            "executor", Set.of("id", "type", "jobId", "attempt"),
            "tenant", Set.of("id"),
            "targets", Set.of("id", "type"),
            "context", Set.of("operationId", "parentEventId", "requestId", "traceId"),
            "record", Set.of("type", "id", "version"),
            "commit", Set.of("state", "id"));
    private static final Set<String> EVENT_OBJECTS = Set.of("actor", "impersonator", "executor", "tenant", "context");
    private static final Set<String> CHANGE_OBJECTS = Set.of("record", "commit");
    private static final String OTHER = "";

    private final Pattern keys;

    private Redaction(Pattern keys) {
        this.keys = keys;
    }

    public static Redaction defaults() {
        return new Redaction(Pattern.compile(SECRET_KEYS, Pattern.CASE_INSENSITIVE));
    }

    /** Also redacts every key and changed field whose name contains one of these texts, ignoring ASCII letter case. */
    public Redaction alsoKeys(String... names) {
        if (names.length == 0) return this;
        // An empty name is part of every key.
        if (Arrays.stream(names).anyMatch(String::isBlank)) throw new IllegalArgumentException("A key to redact is blank");
        String added = Arrays.stream(names).map(Pattern::quote).collect(Collectors.joining("|"));
        return new Redaction(Pattern.compile(keys.pattern() + "|" + added, Pattern.CASE_INSENSITIVE));
    }

    ObjectNode apply(ObjectNode event) {
        ObjectNode copy = event.deepCopy();
        redactObject(copy, "event", false);
        return copy;
    }

    /** @param whole the object's own key matched: only its identifiers stay */
    private void redactObject(ObjectNode object, String kind, boolean whole) {
        boolean changed = kind.equals("change") && object.path("field").isString() && secret(object.path("field").stringValue());
        for (Map.Entry<String, JsonNode> member : object.properties()) {
            String key = member.getKey();
            JsonNode value = member.getValue();
            if (IDENTIFIERS.getOrDefault(kind, Set.of()).contains(key)) {
                // A container here could hide a secret behind the exemption.
                if (value.isContainer()) throw new LogbirdException("event_invalid", "An event identifier is not a single value");
                continue;
            }
            boolean matched = whole || secret(key) || changed && (key.equals("before") || key.equals("after"));
            if (value instanceof ObjectNode child && holdsIdentifiers(kind, key)) redactObject(child, key, matched);
            else if (value instanceof ArrayNode targets && kind.equals("event") && key.equals("targets")) redactArray(targets, "targets", matched);
            else if (matched) member.setValue(StringNode.valueOf(REPLACEMENT));
            else member.setValue(redactValue(value, kind.equals("event") && key.equals("changes") ? "change" : OTHER));
        }
    }

    private static boolean holdsIdentifiers(String kind, String key) {
        return kind.equals("event") && EVENT_OBJECTS.contains(key) || kind.equals("change") && CHANGE_OBJECTS.contains(key);
    }

    private void redactArray(ArrayNode array, String kind, boolean whole) {
        for (int i = 0; i < array.size(); i++) {
            JsonNode entry = array.get(i);
            if (entry instanceof ObjectNode child) redactObject(child, kind, whole);
            else array.set(i, whole ? StringNode.valueOf(REPLACEMENT) : redactValue(entry, OTHER));
        }
    }

    /** @param entryKind the kind of the objects directly inside an array */
    private JsonNode redactValue(JsonNode value, String entryKind) {
        if (value instanceof ObjectNode object) redactObject(object, OTHER, false);
        else if (value instanceof ArrayNode array) redactArray(array, entryKind, false);
        else if (value.isString()) return StringNode.valueOf(SecretText.redact(value.stringValue()));
        return value;
    }

    private boolean secret(String name) {
        return keys.matcher(name).find();
    }
}
