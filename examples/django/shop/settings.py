import os
from urllib.parse import unquote, urlsplit

SECRET_KEY = os.environ.get("DJANGO_SECRET_KEY", "fictional-example-only")
DEBUG = os.environ.get("DJANGO_DEBUG") == "1"
ALLOWED_HOSTS = ["localhost", "127.0.0.1", "testserver"]
ROOT_URLCONF = "shop.urls"
USE_TZ = True
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

INSTALLED_APPS = [
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    # Adds the outbox table and the `logbird_outbox` command.
    "logbird.django",
    "shop",
]
MIDDLEWARE = [
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
]

database = urlsplit(os.environ["DATABASE_URL"])
DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.postgresql",
        "NAME": database.path.lstrip("/"),
        "USER": unquote(database.username or ""),
        "PASSWORD": unquote(database.password or ""),
        "HOST": database.hostname,
        "PORT": database.port or 5432,
    }
}

LOGBIRD_ENDPOINT = os.environ["LOGBIRD_ENDPOINT"]
LOGBIRD = {
    "ENDPOINT": LOGBIRD_ENDPOINT,
    "INGEST_KEY": os.environ["LOGBIRD_INGEST_KEY"],
    "TENANT": "shop.audit.tenant",
    "DEFAULTS": {"source": "shop"},
}
LOGBIRD_READ_KEY = os.environ["LOGBIRD_READ_KEY"]
