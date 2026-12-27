import json
from typing import Any

from django.contrib.auth.models import User
from django.core.management import call_command
from django.core.management.base import BaseCommand
from django.test import Client

from shop.models import Invoice, Membership


class Command(BaseCommand):
    help = "Creates a fictional user and invoice, sends the invoice and prints its history."

    def handle(self, *args: Any, **options: Any) -> None:
        user, _ = User.objects.get_or_create(username="demo-ana")
        membership, _ = Membership.objects.get_or_create(user=user, defaults={"tenant_id": "demo-acme"})
        invoice = Invoice.objects.create(tenant_id=membership.tenant_id, total="120.00")
        browser = Client()
        browser.force_login(user)
        sent = browser.post(f"/invoices/{invoice.pk}/send").json()
        self.stdout.write(f"Stored event {sent['eventId']} with invoice {invoice.pk}")
        call_command("logbird_outbox", "--once", stdout=self.stdout)
        history = browser.get(f"/invoices/{invoice.pk}/history").json()
        self.stdout.write(json.dumps(history, indent=2))
