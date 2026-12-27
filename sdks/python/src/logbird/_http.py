"""One request over the standard library. Redirects are never followed, so a key only reaches the configured origin."""

import http.client
import ssl
import time
from dataclasses import dataclass, field
from functools import cache
from ipaddress import ip_address
from urllib.parse import urlsplit

from ._version import __version__
from .errors import LogbirdError

_CHUNK = 64 * 1024
NO_ANSWER = (OSError, http.client.HTTPException, ValueError)
"""What `Endpoint.request` raises. A host name that cannot be encoded is a ValueError."""


@dataclass(frozen=True, slots=True)
class Response:
    status: int
    headers: http.client.HTTPMessage
    body: bytes | None
    """None when the body was cut off, too large or not needed."""


@dataclass(frozen=True, slots=True)
class Endpoint:
    host: str
    port: int | None
    path: str
    secure: bool
    key: str = field(repr=False)

    @classmethod
    def parse(cls, url: str, key: str, *, allow_insecure_http: bool = False) -> "Endpoint":
        """Plain HTTP is accepted for this machine only, because the key travels in a header."""
        try:
            parts = urlsplit(url)
            port = parts.port
        except (ValueError, TypeError, AttributeError) as error:
            raise LogbirdError("options_invalid") from error
        host = parts.hostname
        if not host or parts.username or parts.query or parts.fragment or not _is_header(url) or not _is_header(key):
            raise LogbirdError("options_invalid")
        if parts.scheme != "https" and not (parts.scheme == "http" and (allow_insecure_http or _is_loopback(host))):
            raise LogbirdError("options_invalid")
        return cls(host, port, parts.path.rstrip("/"), parts.scheme == "https", key)

    def request(
        self,
        method: str,
        path: str,
        *,
        timeout: float,
        limit: int,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> Response:
        """Raises one of `NO_ANSWER` when no answer arrived."""
        deadline = time.monotonic() + timeout
        connection = (
            http.client.HTTPSConnection(self.host, self.port, timeout=timeout, context=_tls())
            if self.secure
            else http.client.HTTPConnection(self.host, self.port, timeout=timeout)
        )
        try:
            connection.request(
                method,
                self.path + path,
                body=body,
                headers={
                    "Authorization": f"Bearer {self.key}",
                    "X-Logbird-SDK": f"python/{__version__}",
                    "User-Agent": f"logbird-python/{__version__}",
                    **({"Content-Type": "application/json"} if body is not None else {}),
                    **(headers or {}),
                },
            )
            response = connection.getresponse()
            return Response(response.status, response.headers, _read(response, limit, deadline))
        finally:
            connection.close()


@cache
def _tls() -> ssl.SSLContext:
    return ssl.create_default_context()


def _is_header(value: str) -> bool:
    return bool(value) and value.isascii() and value.isprintable() and " " not in value


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return False


def _read(response: http.client.HTTPResponse, limit: int, deadline: float) -> bytes | None:
    body = bytearray()
    try:
        while chunk := response.read1(_CHUNK):
            body += chunk
            if len(body) > limit or time.monotonic() > deadline:
                return None
        # read1 ends quietly when the connection closes before Content-Length bytes arrived.
        return None if response.length else bytes(body)
    except (OSError, http.client.HTTPException):
        return None
