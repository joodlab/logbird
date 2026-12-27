"""The cases the TypeScript and .NET SDKs share, and what is specific to Python."""

import copy
import json
import re
from pathlib import Path
from typing import Any

import pytest

from logbird.errors import LogbirdError
from logbird.redaction import MAX_SCANNED_UNITS, Redaction, Redactor, ValuePattern

SDKS = Path(__file__).parents[2]
FIXTURE = json.loads((SDKS / "dotnet/tests/Logbird.Tests/Fixtures/redaction-parity.json").read_text(encoding="utf-8"))


def options(case: dict[str, Any]) -> Redaction:
    given: dict[str, Any] = {
        "add_keys": case.get("addKeys", ()),
        "paths": case.get("paths", ()),
        "keep_paths": case.get("keepPaths", ()),
    }
    flags = re.IGNORECASE if case.get("ignoreCase") else re.NOFLAG
    if case["keys"] is not None:
        given["keys"] = re.compile(case["keys"], flags)
    if case["changeFields"] is not None:
        given["change_fields"] = re.compile(case["changeFields"], flags)
    if case["replacement"] is not None:
        given["replacement"] = case["replacement"]
    values = case.get("values")
    if values is False:
        given["scan_values"] = False
    elif values:
        builtins = values.get("builtins", {})
        everything_off = dict.fromkeys(
            ("privateKey", "urlCredentials", "authorization", "jwt", "apiKey", "paymentCard"), False
        )
        given["detectors"] = everything_off if builtins is False else builtins
        given["patterns"] = [
            ValuePattern(item["pattern"], item.get("replacement")) for item in values.get("patterns", ())
        ]
    return Redaction(**given)


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda case: case["name"])
def test_shared_case(case: dict[str, Any]) -> None:
    event = copy.deepcopy(case["input"])
    if parts := case.get("syntheticKeyParts"):
        # The fixture holds key-shaped text in parts, so that secret scanners leave the repository alone.
        event["metadata"] = {"note": " ".join(f"({prefix}{fill * repeats})" for prefix, repeats, fill in parts)}
    before = copy.deepcopy(event)
    # Python's `$` also matches before a final line feed, as in .NET.
    assert Redactor(options(case))(event) == case.get("expectedDotnet", case["expected"])
    assert event == before


@pytest.mark.parametrize("case", FIXTURE["invalidIdentifiers"], ids=lambda case: case["name"])
def test_an_identifier_must_be_a_single_value(case: dict[str, Any]) -> None:
    with pytest.raises(LogbirdError) as failure:
        Redactor(Redaction(paths=[case["path"]]))(case["input"])
    assert failure.value.code == "redaction_identifier_invalid"


def test_ordinary_values_are_untouched() -> None:
    event = {"action": "booking.updated", "metadata": FIXTURE["ordinaryAuditValues"]}
    keys_only = Redactor(Redaction(scan_values=False))(event)
    assert Redactor(Redaction())(event) == keys_only
    everything = Redaction(
        detectors={"email": True, "phone": True, "iban": True, "ipv4": True},
        keep_paths=["metadata.phoneId.*", "metadata.version.*"],
    )
    assert Redactor(everything)(event) == keys_only


def test_texts_above_the_scan_limit_are_not_scanned() -> None:
    secret = " Bearer abcdefghij0123456789"
    fits = "x" * (MAX_SCANNED_UNITS - len(secret)) + secret
    event = {"action": "note.added", "metadata": {"fits": fits, "over": f"x{fits}"}}
    result = Redactor(Redaction())(event)["metadata"]
    assert result["fits"].endswith("[redacted]")
    assert result["over"] == f"x{fits}"
