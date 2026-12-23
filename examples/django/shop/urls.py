from django.urls import path

from . import views

urlpatterns = [
    path("invoices/<int:invoice_id>/send", views.send_invoice),
    path("invoices/<int:invoice_id>/history", views.invoice_history),
    path("history-token", views.history_token),
]
