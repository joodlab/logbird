"""An `Audit` for each FastAPI request, built from the user your own dependency authenticated."""

from collections.abc import Callable
from typing import Annotated, Any

from fastapi import Depends, Request

from .client import Logbird
from .context import Audit, request_context
from .events import Actor, Impersonator, Tenant


def audit_dependency(
    client: Logbird,
    principal: Callable[..., Any],
    *,
    actor: Callable[[Any], Actor | None],
    tenant: Callable[[Any], Tenant | None] | None = None,
    impersonator: Callable[[Any], Impersonator | None] | None = None,
    ip: Callable[[Request], str | None] | None = None,
    use_operation_header: bool = False,
    use_request_id_header: bool = False,
) -> Callable[..., Audit]:
    """A dependency that returns the request's `Audit`.

    `principal` is the dependency that authenticates the request. FastAPI runs it once per request and shares its
    result, and when it refuses the request, no event can be recorded. `actor`, `tenant` and `impersonator` receive that
    result. The header options are explained at `request_context`.
    """

    def dependency(request: Request, user: Annotated[Any, Depends(principal)]) -> Audit:
        return Audit(
            client,
            actor=lambda: actor(user),
            tenant=(lambda: tenant(user)) if tenant else None,
            impersonator=(lambda: impersonator(user)) if impersonator else None,
            executor={"type": "api"},
            context=request_context(
                request.headers,
                ip=ip(request) if ip else None,
                use_operation_header=use_operation_header,
                use_request_id_header=use_request_id_header,
            ),
        )

    return dependency
