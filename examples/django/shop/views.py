from django.conf import settings
from django.core.exceptions import PermissionDenied
from django.db import transaction
from django.http import HttpRequest, HttpResponse, JsonResponse
from django.shortcuts import get_object_or_404
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_GET, require_POST

from logbird import EVERYTHING, LogbirdError, Reader, Target, changes_between
from logbird.django import audit, field_values, get_outbox

from .audit import tenant
from .models import Invoice

AUDITED = ["status", "total"]


def tenant_id_of(request: HttpRequest) -> str:
    current = tenant(request)
    if current is None:
        raise PermissionDenied
    return str(current["id"])


def reader() -> Reader:
    return Reader(settings.LOGBIRD_ENDPOINT, settings.LOGBIRD_READ_KEY)


@require_POST
def send_invoice(request: HttpRequest, invoice_id: int) -> HttpResponse:
    tenant_id = tenant_id_of(request)
    with transaction.atomic():
        invoice = get_object_or_404(Invoice.objects.select_for_update(), pk=invoice_id, tenant_id=tenant_id)
        target: Target = {"type": "invoice", "id": str(invoice.pk)}
        if invoice.status != "draft":
            # Nothing is written, so there is no transaction to join. This event only waits in memory.
            audit(request).record("invoice.send", outcome="denied", targets=[target])
            return JsonResponse({"error": "already_sent"}, status=409)
        before = field_values(invoice, AUDITED)
        invoice.status = "sent"
        invoice.save(update_fields=["status"])
        # The event is stored if and only if this transaction commits.
        [event_id] = get_outbox().enqueue(
            audit(request).event(
                "invoice.send",
                targets=[target],
                changes=changes_between(before, field_values(invoice, AUDITED)),
            )
        )
    return JsonResponse({"status": invoice.status, "eventId": event_id})


@require_GET
@never_cache
def invoice_history(request: HttpRequest, invoice_id: int) -> HttpResponse:
    tenant_id = tenant_id_of(request)
    invoice = get_object_or_404(Invoice, pk=invoice_id, tenant_id=tenant_id)
    try:
        # Logbird itself limits this reader to one invoice of one tenant.
        scoped = reader().scoped(tenant_id, target=("invoice", invoice.pk), mask=["ip", "user_agent", "actor_email"])
        page = scoped.search(EVERYTHING, start=invoice.created_at)
    except LogbirdError:
        # Never show an empty history for an answer that did not arrive.
        return JsonResponse({"error": "history_unavailable"}, status=503)
    events = [
        {name: event[name] for name in ("id", "timestamp", "action", "outcome", "changes")} for event in page.events
    ]
    return JsonResponse({"events": events, "more": page.next_cursor is not None})


@require_POST
@never_cache
def history_token(request: HttpRequest) -> HttpResponse:
    """The token route for the browser package `@logbird/embed`."""
    tenant_id = tenant_id_of(request)
    try:
        token = reader().viewer_token(tenant_id, mask=["ip", "user_agent", "actor_email"])
    except LogbirdError:
        return JsonResponse({"error": "history_unavailable"}, status=503)
    return JsonResponse(token.as_json())
