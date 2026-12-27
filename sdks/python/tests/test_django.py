"""The Django integration, through the example shop and its real authentication, sessions and PostgreSQL database."""

import json
from collections.abc import Iterator
from io import StringIO
from typing import TYPE_CHECKING, Any

import pytest

from logbird import LogbirdError, uuid7

from .conftest import Logbird, Stub
from .test_live import ENDPOINT, INGEST_KEY, LIVE, READ_KEY, eventually

if TYPE_CHECKING:
    from django.test import Client

pytestmark = pytest.mark.usefixtures("django_database")


@pytest.fixture(autouse=True)
def shop(django_database: str, stub: Stub, logbird: Logbird) -> Iterator[None]:
    from django.conf import settings
    from django.contrib.auth.models import User
    from django.db import connection
    from django.test import override_settings
    from shop.models import Invoice, Membership

    with connection.cursor() as cursor:
        cursor.execute("TRUNCATE auth_user, shop_membership, shop_invoice, logbird_outbox RESTART IDENTITY CASCADE")
    # Ana gets user and invoice 1, Omar 2.
    for name, tenant in (("ana", "t1"), ("omar", "t2")):
        user = User.objects.create_user(name)
        Membership.objects.create(user=user, tenant_id=tenant)
        Invoice.objects.create(tenant_id=tenant, total="10.50")
    User.objects.create_user("guest")
    with override_settings(LOGBIRD_ENDPOINT=stub.url, LOGBIRD={**settings.LOGBIRD, "ENDPOINT": stub.url}):
        yield
    connection.close()


def signed_in(name: str, **options: Any) -> "Client":
    from django.contrib.auth.models import User
    from django.test import Client

    client = Client(**options)
    client.force_login(User.objects.get(username=name))
    return client


def send_outbox() -> None:
    from django.core.management import call_command

    call_command("logbird_outbox", "--once", verbosity=0, stdout=StringIO())


def test_a_change_is_attributed_to_the_session(logbird: Logbird) -> None:
    # Whatever the request claims, the actor and tenant come from the session.
    forged = {"actor": {"id": "someone"}, "tenant": {"id": "t2"}}
    response = signed_in("ana").post(
        "/invoices/1/send",
        data=json.dumps(forged),
        content_type="application/json",
        headers={"User-Agent": "Fictional/1"},
    )
    assert response.json()["status"] == "sent"
    assert not logbird.events
    send_outbox()
    event = logbird.events[response.json()["eventId"]]
    assert event["actor"] == {"type": "user", "id": "1"}
    assert event["tenant"] == {"id": "t1"}
    assert event["executor"] == {"type": "api"}
    assert event["source"] == "shop"
    assert event["targets"] == [{"type": "invoice", "id": "1"}]
    assert event["changes"] == [{"field": "status", "before": "draft", "after": "sent"}]
    assert event["context"]["userAgent"] == "Fictional/1"


def test_another_tenant_sees_and_changes_nothing(logbird: Logbird) -> None:
    signed_in("ana").post("/invoices/1/send")
    send_outbox()
    omar = signed_in("omar")
    assert omar.post("/invoices/1/send").status_code == 404
    assert omar.get("/invoices/1/history").status_code == 404
    assert omar.get("/invoices/2/history").json() == {"events": [], "more": False}
    [event] = signed_in("ana").get("/invoices/1/history").json()["events"]
    assert event["action"] == "invoice.send"
    assert set(event) == {"id", "timestamp", "action", "outcome", "changes"}


def test_without_a_membership_there_is_no_history_and_no_token(stub: Stub) -> None:
    from django.test import Client

    for client in (signed_in("guest"), Client()):
        assert client.get("/invoices/1/history").status_code == 403
        assert client.post("/history-token").status_code == 403
    assert not stub.requests


def test_the_embed_token(stub: Stub) -> None:
    response = signed_in("ana").post("/history-token")
    assert response.json()["scope"] == {"tenantId": "t1", "mask": ["ip", "user_agent", "actor_email"]}
    assert "no-store" in response["Cache-Control"]
    assert signed_in("ana", enforce_csrf_checks=True).post("/history-token").status_code == 403


def test_an_unreachable_logbird_is_not_an_empty_history(stub: Stub) -> None:
    from django.conf import settings
    from django.core.management import CommandError
    from django.test import override_settings

    with override_settings(
        LOGBIRD_ENDPOINT="http://127.0.0.1:9", LOGBIRD={**settings.LOGBIRD, "ENDPOINT": "http://127.0.0.1:9"}
    ):
        ana = signed_in("ana")
        # The business write does not depend on Logbird.
        assert ana.post("/invoices/1/send").status_code == 200
        assert ana.get("/invoices/1/history").status_code == 503
        with pytest.raises(CommandError, match="ingest_request_failed"):
            send_outbox()


def test_a_rollback_leaves_no_event(monkeypatch: pytest.MonkeyPatch) -> None:
    from django.db import connection
    from shop.models import Invoice

    from logbird.django import get_outbox

    outbox = get_outbox()
    enqueue = outbox.enqueue

    def fail_afterwards(*events: Any) -> list[str]:
        enqueue(*events)
        raise RuntimeError("Fictional failure after the event was stored")

    monkeypatch.setattr(outbox, "enqueue", fail_afterwards)
    client = signed_in("ana", raise_request_exception=False)
    assert client.post("/invoices/1/send").status_code == 500
    assert Invoice.objects.get(pk=1).status == "draft"
    with connection.cursor() as cursor:
        cursor.execute("SELECT count(*) FROM logbird_outbox")
        assert cursor.fetchone() == (0,)


def test_an_event_without_a_write_waits_in_memory(logbird: Logbird) -> None:
    from logbird.django import get_client

    ana = signed_in("ana")
    ana.post("/invoices/1/send")
    assert ana.post("/invoices/1/send").status_code == 409
    get_client().flush()
    [event] = logbird.events.values()
    assert (event["outcome"], event["actor"], event["tenant"]) == ("denied", {"type": "user", "id": "1"}, {"id": "t1"})


def test_one_audit_per_request() -> None:
    from django.contrib.auth.models import AnonymousUser
    from django.test import RequestFactory

    from logbird.django import audit

    request = RequestFactory().get("/", headers={"X-Request-Id": "chosen-by-the-caller"})
    request.user = AnonymousUser()
    assert audit(request) is audit(request)
    event = audit(request).event("page.viewed")
    assert event["actor"] is None
    assert event["tenant"] is None
    assert event["context"]["requestId"] != "chosen-by-the-caller"


def test_the_outbox_needs_the_transaction() -> None:
    from django.db import transaction

    from logbird.django import get_outbox

    with pytest.raises(LogbirdError, match="transaction_required"):
        get_outbox().enqueue({"action": "a"})
    # A claim inside a transaction could be undone after its events were sent.
    with pytest.raises(RuntimeError, match="durable"), transaction.atomic():
        get_outbox().drain()


@pytest.mark.skipif(not all(LIVE), reason="LOGBIRD_IT_* is not set")
def test_the_example_with_a_running_logbird() -> None:
    from django.conf import settings
    from django.test import override_settings
    from shop.models import Invoice, Membership

    tenant = f"t-{uuid7()}"
    Membership.objects.filter(tenant_id="t1").update(tenant_id=tenant)
    Invoice.objects.filter(tenant_id="t1").update(tenant_id=tenant)
    config = {**settings.LOGBIRD, "ENDPOINT": ENDPOINT, "INGEST_KEY": INGEST_KEY}
    with override_settings(LOGBIRD=config, LOGBIRD_ENDPOINT=ENDPOINT, LOGBIRD_READ_KEY=READ_KEY):
        ana = signed_in("ana")
        event_id = ana.post("/invoices/1/send").json()["eventId"]
        send_outbox()
        [event] = eventually(lambda: ana.get("/invoices/1/history").json()["events"])
        assert event["id"] == event_id
        assert [(change["before"], change["after"]) for change in event["changes"]] == [("draft", "sent")]
        assert signed_in("omar").get("/invoices/2/history").json()["events"] == []


def test_unknown_settings_are_refused() -> None:
    from django.core.exceptions import ImproperlyConfigured
    from django.test import override_settings

    from logbird.django import get_client

    with override_settings(LOGBIRD={"ENDPOINT": "http://localhost", "INGEST_KEY": "k", "TENNANT": "x"}):
        with pytest.raises(ImproperlyConfigured, match="TENNANT"):
            get_client()


def test_the_migration_can_be_reversed_and_is_complete() -> None:
    from django.core.management import call_command
    from django.db import connection

    call_command("makemigrations", check=True, dry_run=True, verbosity=0)
    call_command("migrate", "logbird", "zero", verbosity=0)
    assert "logbird_outbox" not in connection.introspection.table_names()
    call_command("migrate", verbosity=0)
    assert "logbird_outbox" in connection.introspection.table_names()


def test_the_demo_command(logbird: Logbird) -> None:
    from django.core.management import call_command

    output = StringIO()
    call_command("demo", stdout=output)
    assert "1 delivered, 0 rejected" in output.getvalue()
    assert '"action": "invoice.send"' in output.getvalue()
