from django.conf import settings
from django.db import models


class Membership(models.Model):
    user = models.OneToOneField(settings.AUTH_USER_MODEL, models.CASCADE)
    tenant_id = models.CharField(max_length=50)


class Invoice(models.Model):
    tenant_id = models.CharField(max_length=50)
    status = models.CharField(max_length=10, default="draft")
    total = models.DecimalField(max_digits=10, decimal_places=2)
    created_at = models.DateTimeField(auto_now_add=True)
