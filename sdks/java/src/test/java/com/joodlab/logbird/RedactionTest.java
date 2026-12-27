package com.joodlab.logbird;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.stream.Stream;
import java.util.stream.StreamSupport;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class RedactionTest {
    private static final JsonMapper JSON = new JsonMapper();
    /** The fixture the TypeScript and .NET SDKs run. */
    private static final Path FIXTURE = Path.of("../dotnet/tests/Logbird.Tests/Fixtures/redaction-parity.json");
    /** Settings this SDK does not offer. A case that sets one is out of scope; every other case must pass. */
    private static final Set<String> UNSUPPORTED = Set.of("keys", "changeFields", "replacement", "values", "paths", "keepPaths");

    @TestFactory
    Stream<DynamicTest> matchesTheOtherSdksOnEverySharedCaseWithTheDefaultRules() {
        List<JsonNode> cases = StreamSupport.stream(JSON.readTree(FIXTURE).get("cases").spliterator(), false)
                .filter(c -> UNSUPPORTED.stream().noneMatch(c::hasNonNull))
                .toList();
        assertTrue(cases.size() >= 15, "only " + cases.size() + " shared cases apply");
        return cases.stream().map(c -> DynamicTest.dynamicTest(c.get("name").stringValue(), () -> {
            ObjectNode input = (ObjectNode) c.get("input");
            if (c.has("syntheticKeyParts")) ((ObjectNode) input.get("metadata")).put("note", keys(c.get("syntheticKeyParts")));
            assertEquals(c.get("expected"), Redaction.defaults().alsoKeys(names(c)).apply(input));
        }));
    }

    @Test
    void anAddedKeyRedactsMetadataAndBothSidesOfAChangeButNoIdentifier() {
        JsonNode event = JSON.readTree(new EventPreparer(Redaction.defaults().alsoKeys("doorCode", "tenant")).prepare(
                AuditEvent.builder("booking.door_code_changed")
                        .tenant(new AuditEvent.Tenant("azure-hotels", "Azure Hotels"))
                        .change(AuditEvent.Change.of("doorcode", "1111", "2222").record("booking", "b-1", 3))
                        .metadata("oldDoorCode", List.of("1111"))
                        .build()).body());
        assertEquals("""
                {"action":"booking.door_code_changed","tenant":{"id":"azure-hotels","name":"[redacted]"},\
                "changes":[{"field":"doorcode","after":"[redacted]","before":"[redacted]","record":{"type":"booking","id":"b-1","version":3}}],\
                "metadata":{"oldDoorCode":"[redacted]"}}""", ((ObjectNode) event).without(List.of("id", "occurredAt")).toString());
    }

    @Test
    void refusesABlankKeyBecauseItWouldRedactEverything() {
        assertThrows(IllegalArgumentException.class, () -> Redaction.defaults().alsoKeys("email", ""));
    }

    private static String[] names(JsonNode parityCase) {
        return StreamSupport.stream(parityCase.path("addKeys").spliterator(), false).map(JsonNode::stringValue).toArray(String[]::new);
    }

    /** The fixture holds key-shaped values in parts, so secret scanners do not flag it. */
    private static String keys(JsonNode parts) {
        List<String> keys = new ArrayList<>();
        for (JsonNode part : parts) keys.add("(" + part.get(0).stringValue() + part.get(2).stringValue().repeat(part.get(1).intValue()) + ")");
        return String.join(" ", keys);
    }
}
