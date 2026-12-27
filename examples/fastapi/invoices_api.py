"""A small invoice API that writes its audit trail in the same transaction as the invoice."""

import hashlib
import os
import threading
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from decimal import Decimal
from typing import Annotated, Any

from fastapi import Depends, FastAPI, HTTPException, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.security import HTTPBearer
from fastapi.security.http import HTTPAuthorizationCredentials
from sqlalchemy import DateTime, Engine, Numeric, String, create_engine, select
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column

from logbird import EVERYTHING, Audit, Logbird, LogbirdError, Reader
from logbird.fastapi import audit_dependency
from logbird.sqlalchemy import SqlAlchemyOutbox, model_changes, outbox_table_sql


class Base(DeclarativeBase):
    pass


class ApiSession(Base):
    """A signed-in user. Your product has its own way to do this."""

    __tablename__ = "api_sessions"
    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str]
    tenant_id: Mapped[str]


class Invoice(Base):
    __tablename__ = "invoices"
    id: Mapped[int] = mapped_column(primary_key=True)
    tenant_id: Mapped[str]
    status: Mapped[str] = mapped_column(default="draft")
    total: Mapped[Decimal] = mapped_column(Numeric(10, 2))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: datetime.now(UTC))


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def create_tables(engine: Engine) -> None:
    """For the example only. In your product these statements belong in a migration."""
    with engine.begin() as connection:
        Base.metadata.create_all(connection)
        for statement in outbox_table_sql():
            connection.exec_driver_sql(statement)


def create_app(engine: Engine, *, endpoint: str, ingest_key: str, read_key: str) -> FastAPI:
    client = Logbird(endpoint, ingest_key, defaults={"source": "invoices-api"})
    outbox = SqlAlchemyOutbox(engine, endpoint=endpoint, ingest_key=ingest_key, defaults={"source": "invoices-api"})
    reader = Reader(endpoint, read_key)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        # Every process of the app may do this at once. A separate worker process works the same way.
        stop = threading.Event()
        sender = threading.Thread(target=outbox.run, args=[stop], name="logbird-outbox")
        sender.start()
        yield
        stop.set()
        await run_in_threadpool(sender.join)
        await run_in_threadpool(client.close)

    app = FastAPI(lifespan=lifespan)

    def database() -> Iterator[Session]:
        with Session(engine) as session:
            yield session

    Database = Annotated[Session, Depends(database)]  # noqa: N806

    def current_user(
        credentials: Annotated[HTTPAuthorizationCredentials, Depends(HTTPBearer())], db: Database
    ) -> ApiSession:
        user = db.get(ApiSession, token_hash(credentials.credentials))
        if user is None:
            raise HTTPException(401)
        return user

    User = Annotated[ApiSession, Depends(current_user)]  # noqa: N806
    RequestAudit = Annotated[  # noqa: N806
        Audit,
        Depends(
            audit_dependency(
                client,
                current_user,
                actor=lambda user: {"type": "user", "id": user.user_id},
                tenant=lambda user: {"id": user.tenant_id},
            )
        ),
    ]

    @app.post("/invoices/{invoice_id}/send")
    def send_invoice(invoice_id: int, user: User, audit: RequestAudit, db: Database) -> dict[str, str]:
        owned = select(Invoice).where(Invoice.id == invoice_id, Invoice.tenant_id == user.tenant_id)
        invoice = db.scalars(owned.with_for_update()).one_or_none()
        if invoice is None:
            raise HTTPException(404)
        if invoice.status != "draft":
            # Nothing is written, so there is no transaction to join. This event only waits in memory.
            audit.record("invoice.send", outcome="denied", targets=[{"type": "invoice", "id": str(invoice_id)}])
            raise HTTPException(409, "already_sent")
        invoice.status = "sent"
        event = audit.event(
            "invoice.send",
            targets=[{"type": "invoice", "id": str(invoice_id)}],
            changes=model_changes(invoice, only=["status", "total"]),
        )
        [event_id] = outbox.enqueue(db, event)
        # The invoice and its event are stored together, or neither is.
        db.commit()
        return {"status": "sent", "eventId": event_id}

    @app.get("/invoices/{invoice_id}/history")
    def invoice_history(invoice_id: int, user: User, db: Database, response: Response) -> dict[str, Any]:
        invoice = db.get(Invoice, invoice_id)
        if invoice is None or invoice.tenant_id != user.tenant_id:
            raise HTTPException(404)
        response.headers["Cache-Control"] = "no-store"
        try:
            # Logbird itself limits this reader to one invoice of one tenant.
            scoped = reader.scoped(
                user.tenant_id, target=("invoice", invoice_id), mask=["ip", "user_agent", "actor_email"]
            )
            page = scoped.search(EVERYTHING, start=invoice.created_at)
        except LogbirdError as error:
            # Never show an empty history for an answer that did not arrive.
            raise HTTPException(503, "history_unavailable") from error
        shown = ("id", "timestamp", "action", "outcome", "changes")
        events = [{name: event[name] for name in shown} for event in page.events]
        return {"events": events, "more": page.next_cursor is not None}

    @app.post("/history-token")
    def history_token(user: User, response: Response) -> dict[str, Any]:
        """The token route for the browser package `@logbird/embed`."""
        response.headers["Cache-Control"] = "no-store"
        try:
            return reader.viewer_token(user.tenant_id, mask=["ip", "user_agent", "actor_email"]).as_json()
        except LogbirdError as error:
            raise HTTPException(503, "history_unavailable") from error

    return app


def app() -> FastAPI:
    """For `uvicorn --factory invoices_api:app`."""
    return create_app(
        create_engine(os.environ["DATABASE_URL"]),
        endpoint=os.environ["LOGBIRD_ENDPOINT"],
        ingest_key=os.environ["LOGBIRD_INGEST_KEY"],
        read_key=os.environ["LOGBIRD_READ_KEY"],
    )


if __name__ == "__main__":
    engine = create_engine(os.environ["DATABASE_URL"])
    create_tables(engine)
    with Session(engine) as session, session.begin():
        session.add(ApiSession(token_hash=token_hash("fictional-ana"), user_id="ana", tenant_id="demo-acme"))
        session.add(Invoice(tenant_id="demo-acme", total=Decimal("120.00")))
