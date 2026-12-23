from django.http import HttpRequest

from logbird import Tenant

from .models import Membership


def tenant(request: HttpRequest) -> Tenant | None:
    """The tenant of the signed-in user. The request cannot choose it."""
    if not request.user.is_authenticated:
        return None
    membership = Membership.objects.filter(user=request.user).first()
    return {"id": membership.tenant_id} if membership else None
