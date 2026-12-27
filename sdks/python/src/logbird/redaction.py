"""Removes secrets from an event before it is queued or stored.

The rules and detectors follow the TypeScript and .NET SDKs, and `tests/test_redaction.py` runs their shared cases.
"""

import base64
import re
import unicodedata
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, get_args

from .errors import LogbirdError

Detector = Literal[
    "privateKey",
    "urlCredentials",
    "authorization",
    "jwt",
    "apiKey",
    "paymentCard",
    "email",
    "phone",
    "iban",
    "ipv4",
]
PERSONAL_DATA_DETECTORS: frozenset[Detector] = frozenset({"email", "phone", "iban", "ipv4"})
DEFAULT_SECRET_KEYS = re.compile(
    r"passw(or)?d|secret|token|otp|api[-_]?key|authorization|cookie|credential|private[-_]?key",
    re.IGNORECASE | re.ASCII,
)
MAX_SCANNED_UNITS = 65_536


def utf16_length(value: str) -> int:
    """Logbird and its SDKs count text limits in UTF-16 code units."""
    return len(value) + sum(char > "\uffff" for char in value)


@dataclass(frozen=True, slots=True)
class ValuePattern:
    """Replaces every match in text values. Keep it linear-time: it runs on each captured string."""

    pattern: str
    replacement: str | None = None


@dataclass(frozen=True, slots=True, kw_only=True)
class Redaction:
    """What to remove before an event leaves the process. The defaults remove secrets and leave personal data."""

    keys: re.Pattern[str] = DEFAULT_SECRET_KEYS
    """Matches any part of a key, at any depth."""
    add_keys: Sequence[str] = ()
    """Extra literal parts of keys, such as `"email"`. ASCII letter case is ignored."""
    change_fields: re.Pattern[str] | None = None
    """Matches a change's `field`. By default `keys` and `add_keys` apply to the field and its dotted parts."""
    paths: Sequence[str] = ()
    """Exact places to redact, such as `"metadata.guest.contact"` or `"targets.*.name"`."""
    keep_paths: Sequence[str] = ()
    """Exact places to leave alone. What is below them is still checked."""
    replacement: str = "[redacted]"
    detectors: Mapping[Detector, bool] = field(default_factory=dict)
    """Turns single value detectors on or off. `PERSONAL_DATA_DETECTORS` are off by default."""
    patterns: Sequence[ValuePattern] = ()
    scan_values: bool = True
    enabled: bool = True


# Identifiers are kept: a redacted id would merge every actor, tenant or record into one.
_IDENTIFIERS: dict[str, tuple[str, ...]] = {
    "top": ("id", "action"),
    "actor": ("id", "type"),
    "impersonator": ("id",),
    "executor": ("id", "type", "jobId", "attempt"),
    "tenant": ("id",),
    "targets": (),
    "target": ("id", "type"),
    "context": ("operationId", "parentEventId", "requestId", "traceId"),
    "record": ("type", "id", "version"),
    "commit": ("state", "id"),
}
_NESTED = {
    "top": ("actor", "impersonator", "executor", "tenant", "targets", "context"),
    "change": ("record", "commit"),
}

_PATH_PART = re.compile(r"(?:\\.|[^.\\])+", re.DOTALL)
_PATH_SEGMENT = re.compile(r"\*|(?:[^.*\\]|\\[.*\\])+")
_ASCII_LOWER = str.maketrans({chr(code): chr(code + 32) for code in range(65, 91)})


class _Paths:
    """The configured paths as a tree. `None` as a key stands for `*`."""

    __slots__ = ("children", "keep", "redact")

    def __init__(self) -> None:
        self.children: dict[str | None, _Paths] = {}
        self.redact = False
        self.keep = False

    def add(self, path: str) -> "_Paths":
        parts = _PATH_PART.findall(path)
        if ".".join(parts) != path or not parts or not all(_PATH_SEGMENT.fullmatch(part) for part in parts):
            raise LogbirdError("redaction_options_invalid")
        node = self
        for part in parts:
            key = None if part == "*" else re.sub(r"\\([.*\\])", r"\1", part)
            node = node.children.setdefault(key, _Paths())
        return node


def _below(nodes: Sequence[_Paths], key: str) -> list[_Paths]:
    return [child for node in nodes for name in (key, None) if (child := node.children.get(name))]


class Redactor:
    """Returns a redacted copy of an event made of plain JSON types."""

    def __init__(self, options: Redaction) -> None:
        self._options = options
        self._names = [name.translate(_ASCII_LOWER) for name in options.add_keys]
        self._scan = _scanner(options)
        root = _Paths()
        for path in options.paths:
            root.add(path).redact = True
        for path in options.keep_paths:
            root.add(path).keep = True
        self._paths = [root]

    def __call__(self, event: dict[str, Any]) -> dict[str, Any]:
        return self._members(event, "top", self._paths) if self._options.enabled else event

    def _matches(self, key: str) -> bool:
        lowered = key.translate(_ASCII_LOWER)
        return bool(self._options.keys.search(key)) or any(name in lowered for name in self._names)

    def _matches_change(self, name: object) -> bool:
        if not isinstance(name, str):
            return False
        if self._options.change_fields:
            return bool(self._options.change_fields.search(name))
        return self._matches(name) or any(self._matches(part) for part in name.split("."))

    def _members(
        self, node: dict[str, Any], level: str, paths: Sequence[_Paths], whole: bool = False
    ) -> dict[str, Any]:
        """`whole` redacts every member that is not an identifier."""
        identifiers = _IDENTIFIERS.get(level, ())
        changed = level == "change" and self._matches_change(node.get("field"))
        copy: dict[str, Any] = {}
        for key, value in node.items():
            if key in identifiers:
                if isinstance(value, dict | list):
                    raise LogbirdError("redaction_identifier_invalid")
                copy[key] = value
                continue
            below = _below(paths, key)
            forced = whole or (changed and key in ("before", "after"))
            matched = self._is_matched(key, below, forced)
            nested = key in _NESTED.get(level, ())
            if nested and key == "targets" and isinstance(value, list):
                copy[key] = self._targets(value, below, matched)
            elif nested and key != "targets" and isinstance(value, dict):
                copy[key] = self._members(value, key, below, matched)
            elif matched:
                copy[key] = self._options.replacement
            elif level == "top" and key == "changes" and isinstance(value, list):
                copy[key] = self._items(value, below, "change")
            else:
                copy[key] = self._value(value, below)
        return copy

    def _is_matched(self, key: str, below: Sequence[_Paths], forced: bool) -> bool:
        kept = any(path.keep for path in below)
        return forced or any(path.redact for path in below) or (not kept and self._matches(key))

    def _targets(self, items: list[Any], paths: Sequence[_Paths], whole: bool) -> list[Any]:
        copy: list[Any] = []
        for index, item in enumerate(items):
            below = _below(paths, str(index))
            matched = self._is_matched(str(index), below, whole)
            if isinstance(item, dict):
                copy.append(self._members(item, "target", below, matched))
            else:
                copy.append(self._options.replacement if matched else self._value(item, below))
        return copy

    def _items(self, items: list[Any], paths: Sequence[_Paths], level: str = "") -> list[Any]:
        copy: list[Any] = []
        for index, item in enumerate(items):
            below = _below(paths, str(index))
            if self._is_matched(str(index), below, False):
                copy.append(self._options.replacement)
            elif level and isinstance(item, dict):
                copy.append(self._members(item, level, below))
            else:
                copy.append(self._value(item, below))
        return copy

    def _value(self, value: Any, paths: Sequence[_Paths]) -> Any:
        if isinstance(value, dict):
            return self._members(value, "", paths)
        if isinstance(value, list):
            return self._items(value, paths)
        if isinstance(value, str) and self._scan and not any(path.keep for path in paths):
            return self._scan(value)
        return value


_PEM = re.compile(r"-----(BEGIN|END) ((?:[A-Z0-9]+ ){0,4}PRIVATE KEY)-----")
_URL_CREDENTIALS = re.compile(
    r"""(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*://[^\x00-\x20:/?#<>"']*:)[^\x00-\x20/?#<>"']+@"""
)
_AUTHORIZATION = re.compile(
    r"""(?<![A-Za-z0-9_-])((?:proxy-)?authorization["']?[ \t]*[:=][ \t]*(?:["'][ \t]*)?)?(bearer|basic)[ \t]+""",
    re.IGNORECASE | re.ASCII,
)
_TOKEN68 = re.compile(r"([A-Za-z0-9._~+/-]+)=*")
_TOKEN_MARKER = re.compile(r"[0-9._~+/-]")
_BASE64 = re.compile(r"[A-Za-z0-9+/]+={0,2}")
_JWT = re.compile(
    r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])"
)
_API_KEY = re.compile(
    r"(?<![A-Za-z0-9_-])(?:(?:lb|tm)_(?:read|ingest)_(?:[A-Za-z0-9]{48}|[A-Za-z0-9]{32})|gh[opusr]_[A-Za-z0-9]{36}"
    r"|github_pat_[A-Za-z0-9_]{22,}|npm_[A-Za-z0-9]{36}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{20,}"
    r"|(?:xox[abprs]|xapp)-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_])"
)
_DIGITS = re.compile(r"[0-9]+")
_EMAIL = re.compile(
    r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,8}([A-Za-z]{2,63})"
    r"(?![A-Za-z0-9_-]|\.[A-Za-z0-9])"
)
_PHONE = re.compile(r"(?<![A-Za-z0-9_+])\+[1-9](?:[ -]?[0-9]){7,}(?![0-9])")
_IBAN = re.compile(
    r"(?<![A-Za-z0-9_])[A-Za-z]{2}[0-9]{2}(?:[A-Za-z0-9]{11,30}|(?: [A-Za-z0-9]{4}){2,7} [A-Za-z0-9]{1,4})"
    r"(?![A-Za-z0-9_])"
)
# SWIFT IBAN Registry, release 103 (September 2026), as in the other SDKs.
_IBAN_LENGTHS = {
    entry[:2]: int(entry[2:])
    for entry in (  # noqa: SIM905
        "AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 "
        "ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 "
        "LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 "
        "PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 "
        "YE30"
    ).split()
}
_OCTET = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])"
_IPV4 = re.compile(rf"(?<![A-Za-z0-9_.])(?:{_OCTET}\.){{3}}({_OCTET})(?![A-Za-z0-9_]|\.[0-9])")


def _private_keys(value: str, replacement: str) -> str:
    parts: list[str] = []
    start = end = 0
    label: str | None = None
    for marker in _PEM.finditer(value):
        if marker[1] == "BEGIN":
            start, label = marker.start(), marker[2]
        elif marker[2] == label:
            parts += value[end:start], replacement
            end, label = marker.end(), None
    return "".join(parts) + value[end:]


def _authorization(value: str, replacement: str) -> str:
    parts: list[str] = []
    copied = 0
    for scheme in _AUTHORIZATION.finditer(value):
        if scheme.start() < copied or not (token := _TOKEN68.match(value, scheme.end())):
            continue
        if scheme[1]:
            secret = True
        elif scheme[2].lower() == "basic":
            secret = len(token[0]) % 4 == 0 and bool(_BASE64.fullmatch(token[0])) and b":" in base64.b64decode(token[0])
        else:
            secret = len(token[1]) >= 20 and bool(_TOKEN_MARKER.search(token[1]))
        if secret:
            parts += value[copied : scheme.end()], replacement
            copied = token.end()
    return "".join(parts) + value[copied:]


def _is_word(char: str) -> bool:
    return unicodedata.category(char)[0] in "LN"


def _is_card(digits: str) -> bool:
    length, two, three, four = len(digits), int(digits[:2]), int(digits[:3]), int(digits[:4])
    if digits[0] == "4":
        issued = length in (16, 19)
    elif 51 <= two <= 55 or 2221 <= four <= 2720:
        issued = length == 16
    elif two in (34, 37):
        issued = length == 15
    elif two == 36:
        issued = length >= 14
    elif 300 <= three <= 305 or two in (38, 39):
        issued = length == 14 or length >= 16
    else:
        issued = length >= 16 and (
            four == 6011 or 644 <= three <= 649 or two == 65 or 3528 <= four <= 3589 or two == 62
        )
    doubled = (sum(divmod(int(digit) * (1 + index % 2), 10)) for index, digit in enumerate(reversed(digits)))
    return issued and sum(doubled) % 10 == 0


def _cards(value: str, _: str) -> str:
    parts: list[str] = []
    copied = 0
    for run in _DIGITS.finditer(value):
        start = run.start()
        before = value[start - 1] if start else ""
        if start < copied or len(run[0]) > 19 or run[0][0] not in "23456":
            continue
        if before and (before in "+_/#-" or _is_word(before)):
            continue
        digits, end, card_end = "", start, start
        while len(digits) < 19:
            digits += value[end]
            end += 1
            following = value[end : end + 1]
            if "0" <= following <= "9":
                continue
            another_group = following in (" ", "-") and "0" <= value[end + 1 : end + 2] <= "9"
            joined = (another_group and following == "-") or following == "_" or (following and _is_word(following))
            if len(digits) >= 13 and not joined and _is_card(digits):
                card_end = end
                last_four = digits[-4:]
                if len(digits) == end - start:
                    break
            if not another_group:
                break
            end += 1
        if card_end > start:
            parts += value[copied:start], f"****{last_four}"
            copied = card_end
    return "".join(parts) + value[copied:]


def _phone(match: re.Match[str]) -> str:
    following = match.string[match.end() : match.end() + 1]
    digits = re.sub("[^0-9]", "", match[0])
    if len(digits) > 15 or re.match("[A-Za-z0-9_]", following):
        return match[0]
    return f"+****{digits[-4:]}"


def _iban(match: re.Match[str]) -> str:
    candidate = match[0]
    length = _IBAN_LENGTHS.get(candidate[:2].upper())
    if length is None:
        return candidate
    grouped = candidate[4] == " "
    end = length + (length - 1) // 4 if grouped else length
    if len(candidate) != end and not (grouped and candidate[end : end + 1] == " "):
        return candidate
    compact = candidate[:end].replace(" ", "")
    if len(compact) != length:
        return candidate
    rotated = compact[4:] + compact[:4]
    valid = int("".join(str(int(char, 36)) for char in rotated)) % 97 == 1
    return f"****{compact[-4:]}{candidate[end:]}" if valid else candidate


Scan = Callable[[str, str], str]
_DETECTORS: dict[Detector, Scan] = {
    "privateKey": _private_keys,
    "urlCredentials": lambda value, mask: _URL_CREDENTIALS.sub(lambda match: f"{match[1]}{mask}@", value),
    "authorization": _authorization,
    "jwt": lambda value, mask: _JWT.sub(lambda _: mask, value),
    "apiKey": lambda value, mask: _API_KEY.sub(lambda _: mask, value),
    "paymentCard": _cards,
    "email": lambda value, _: _EMAIL.sub(lambda match: f"{match[0][0]}***@***.{match[1]}", value),
    "phone": lambda value, _: _PHONE.sub(_phone, value),
    "iban": lambda value, _: _IBAN.sub(_iban, value),
    "ipv4": lambda value, _: _IPV4.sub(lambda match: f"***.***.***.{match[1]}", value),
}


def _custom(pattern: re.Pattern[str], literal: str) -> Scan:
    return lambda value, _: pattern.sub(lambda match: literal if match[0] else "", value)


def _scanner(options: Redaction) -> Callable[[str], str] | None:
    """Built-in detectors in a fixed order, then the custom patterns."""
    if not options.scan_values:
        return None
    if unknown := set(options.detectors) - set(get_args(Detector)):
        raise LogbirdError("redaction_options_invalid") from ValueError(f"Unknown detectors: {sorted(unknown)}")
    scans = [
        scan for name, scan in _DETECTORS.items() if options.detectors.get(name, name not in PERSONAL_DATA_DETECTORS)
    ]
    for item in options.patterns:
        literal = options.replacement if item.replacement is None else item.replacement
        # ASCII gives \d, \w and \s the meaning they have in the other SDKs.
        scans.append(_custom(re.compile(item.pattern, re.ASCII), literal))

    def scan_text(value: str) -> str:
        if utf16_length(value) > MAX_SCANNED_UNITS:
            return value
        for scan in scans:
            value = scan(value, options.replacement)
        return value

    return scan_text if scans else None
