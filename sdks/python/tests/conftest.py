"""A small HTTP server that answers as a test tells it to, over a real socket, and a PostgreSQL database of its own."""

import json
import os
import secrets
import threading
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest


@dataclass
class Request:
    method: str
    path: str
    headers: dict[str, str]
    body: Any
    raw: bytes = b""


@dataclass
class Answer:
    status: int
    body: Any = None
    headers: dict[str, str] = field(default_factory=dict)


Handler = Callable[[Request], Answer]


def receipt(ids: list[str], rejected: list[dict[str, Any]] | None = None, **more: Any) -> Answer:
    return Answer(202, {"accepted": len(ids), "ids": ids, "rejected": rejected or [], "warnings": [], **more})


def accept_all(request: Request) -> Answer:
    return receipt([event["id"] for event in request.body["events"]])


class Stub:
    def __init__(self) -> None:
        self.requests: list[Request] = []
        self.handler: Handler = accept_all
        stub = self

        class Handle(BaseHTTPRequestHandler):
            def respond(self) -> None:
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                request = Request(
                    self.command,
                    self.path,
                    {name.lower(): value for name, value in self.headers.items()},
                    json.loads(raw) if raw else None,
                    raw,
                )
                stub.requests.append(request)
                answer = stub.handler(request)
                body = answer.body if isinstance(answer.body, bytes) else json.dumps(answer.body).encode()
                self.send_response(answer.status)
                headers = {"Content-Length": str(len(body)), **answer.headers}
                for name, value in headers.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST = respond  # noqa: N815

            def log_message(self, format: str, *args: Any) -> None:
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handle)
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.01})
        self._thread.start()

    @property
    def events(self) -> list[dict[str, Any]]:
        return [event for request in self.requests for event in request.body["events"]]

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join()


@pytest.fixture
def stub() -> Iterator[Stub]:
    server = Stub()
    yield server
    server.close()


@pytest.fixture(scope="module")
def database_url() -> Iterator[str]:
    """A new database on the server of LOGBIRD_TEST_DATABASE_URL. Only this database is ever changed or dropped."""
    server = os.environ.get("LOGBIRD_TEST_DATABASE_URL")
    if not server:
        pytest.skip("LOGBIRD_TEST_DATABASE_URL is not set")
    # Imported here, so that the tests of the core client run without any database package.
    import psycopg
    from sqlalchemy import make_url

    name = f"logbird_python_scratch_{secrets.token_hex(5)}"
    with psycopg.connect(server, autocommit=True) as admin:
        admin.execute(f'CREATE DATABASE "{name}" TEMPLATE template0'.encode())
        try:
            yield make_url(server).set(drivername="postgresql", database=name).render_as_string(hide_password=False)
        finally:
            admin.execute(f'DROP DATABASE "{name}" WITH (FORCE)'.encode())


@pytest.fixture(scope="module")
def django_database(database_url: str) -> str:
    """The Django example on the test database, migrated. Import Django code only inside a test that uses this."""
    os.environ |= {
        "DJANGO_SETTINGS_MODULE": "shop.settings",
        "DATABASE_URL": database_url,
        "LOGBIRD_ENDPOINT": "http://127.0.0.1:9",
        "LOGBIRD_INGEST_KEY": "lb_ingest_fictional",
        "LOGBIRD_READ_KEY": "lb_read_fictional",
    }
    import django
    from django.core.management import call_command

    django.setup()
    call_command("migrate", verbosity=0)
    return database_url


class Logbird:
    """Stores events and answers scoped reads, enough to follow an event through an example app."""

    def __init__(self) -> None:
        self.events: dict[str, dict[str, Any]] = {}
        self._scopes: dict[str, dict[str, Any]] = {}

    def __call__(self, request: Request) -> Answer:
        if request.path == "/v1/events" and request.method == "POST":
            for event in request.body["events"]:
                self.events.setdefault(event["id"], event)
            return accept_all(request)
        if request.path == "/v1/viewer-tokens":
            token = f"lbv1.{len(self._scopes)}"
            self._scopes[token] = request.body["scope"]
            return Answer(201, {"token": token, "expiresAt": "later", "scope": request.body["scope"]})
        # The read key itself is refused, so an example that forgets the scope fails.
        scope = self._scopes.get(request.headers["authorization"].removeprefix("Bearer "))
        if scope is None:
            return Answer(403)
        target = scope.get("target")
        found = [
            {"timestamp": event["occurredAt"], "receivedAt": event["occurredAt"], "attributes": {}, **event}
            for event in self.events.values()
            if event["tenant"]["id"] == scope["tenantId"] and (target is None or target in event["targets"])
        ]
        rows = [{"changes": [], "outcome": "success", **row} for row in found]
        return Answer(200, {"data": rows, "nextCursor": None, "total": len(rows), "tookMs": 1})


@pytest.fixture
def logbird(stub: Stub) -> Logbird:
    stub.handler = server = Logbird()
    return server
