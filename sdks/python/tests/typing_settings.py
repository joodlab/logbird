"""The Django example's settings for mypy, which must import them without a database or a server."""

import os

for name in ("DATABASE_URL", "LOGBIRD_ENDPOINT", "LOGBIRD_INGEST_KEY", "LOGBIRD_READ_KEY"):
    os.environ.setdefault(name, "http://localhost")

from shop.settings import *  # noqa: E402, F403
