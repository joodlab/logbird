"""The Python code in the documentation parses, and every name it imports from this package exists."""

import ast
import importlib
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).parents[3]
BLOCKS = [
    pytest.param(block, id=f"{page.name}-{number}")
    for page in (ROOT / "sdks/python/README.md", ROOT / "docs/sdk-python.md")
    for number, block in enumerate(re.findall(r"^```python\n(.*?)^```$", page.read_text(encoding="utf-8"), re.S | re.M))
]


@pytest.mark.parametrize("block", BLOCKS)
def test_code_block(block: str) -> None:
    for node in ast.walk(ast.parse(block)):
        if isinstance(node, ast.ImportFrom) and node.module and node.module.split(".")[0] == "logbird":
            if node.module == "logbird.django":
                source = (ROOT / "sdks/python/src/logbird/django/__init__.py").read_text(encoding="utf-8")
                assert all(f"def {alias.name}(" in source for alias in node.names)
                continue
            module = importlib.import_module(node.module)
            assert all(hasattr(module, alias.name) for alias in node.names)
