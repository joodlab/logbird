import signal
import threading
from argparse import ArgumentParser
from typing import Any

from django.core.management.base import BaseCommand, CommandError
from django.db import DEFAULT_DB_ALIAS

from logbird.django import get_outbox


class Command(BaseCommand):
    help = "Sends the events in the Logbird outbox. Runs until it is stopped, or once with --once."

    def add_arguments(self, parser: ArgumentParser) -> None:
        parser.add_argument(
            "--once", action="store_true", help="Send what is due and exit. Fails when events are left."
        )
        parser.add_argument("--interval", type=float, default=1.0, help="Seconds between two checks.")
        parser.add_argument("--database", default=DEFAULT_DB_ALIAS)

    def handle(self, *args: Any, **options: Any) -> None:
        outbox = get_outbox(options["database"])
        if options["once"]:
            result = outbox.drain()
            self.stdout.write(f"{result.delivered} delivered, {result.rejected} rejected")
            if result.failure:
                raise CommandError(str(result.failure))
            return
        stop = threading.Event()
        for name in (signal.SIGINT, signal.SIGTERM):
            signal.signal(name, lambda *_: stop.set())
        outbox.run(stop, interval=options["interval"])
