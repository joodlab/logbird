"""Compares two versions of a record."""

from collections.abc import Mapping, Sequence
from typing import Any

from .events import Change, ChangeCommit, ChangeRecord, plain

MAX_COMPARED_DEPTH = 5


def changes_between(
    before: Mapping[str, object] | None,
    after: Mapping[str, object] | None,
    *,
    only: Sequence[str] | None = None,
    ignore: Sequence[str] = (),
    record: ChangeRecord | None = None,
    commit: ChangeCommit | None = None,
) -> list[Change]:
    """The fields that differ, for an event's `changes`.

    Pass None for a record that was created or deleted. Nested objects are compared field by field, as `address.city`,
    and lists as one value. `only` and `ignore` take such paths and cover what is below them. Prefer `only`: a column
    added later is then not recorded by accident.

    `record` and `commit` are stated on every change. Use them when one event changes several records. Set `commit` only
    to what you checked: Logbird never infers it.
    """
    changes: list[Change] = []

    def wanted(path: str) -> bool:
        return not _covers(ignore, path) and (only is None or _covers(only, path))

    def leads_to_wanted(path: str) -> bool:
        return only is None or any(name.startswith(f"{path}.") for name in only)

    def compare(left: dict[str, Any], right: dict[str, Any], prefix: str, depth: int) -> None:
        for key in [*left, *(key for key in right if key not in left)]:
            path = f"{prefix}{key}"
            if _covers(ignore, path) or not (wanted(path) or leads_to_wanted(path)):
                continue
            old, new = left.get(key), right.get(key)
            nested = [value for present, value in ((key in left, old), (key in right, new)) if present]
            if depth < MAX_COMPARED_DEPTH and any(nested) and all(isinstance(value, dict) for value in nested):
                compare(old or {}, new or {}, f"{path}.", depth + 1)
            elif wanted(path) and not (key in left and key in right and same_json(old, new)):
                change: Change = {"field": path}
                if key in left:
                    change["before"] = old
                if key in right:
                    change["after"] = new
                changes.append(change)

    compare(plain(before or {}), plain(after or {}), "", 1)
    for change in changes:
        if record:
            change["record"] = record
        if commit:
            change["commit"] = commit
    return changes


def _covers(paths: Sequence[str], path: str) -> bool:
    return any(path == name or path.startswith(f"{name}.") for name in paths)


def same_json(left: Any, right: Any) -> bool:
    """Equality of JSON values. Python alone would call True and 1 equal."""
    if isinstance(left, bool) or isinstance(right, bool):
        return left is right
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(same_json(value, right[key]) for key, value in left.items())
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(map(same_json, left, right))
    return bool(left == right)
