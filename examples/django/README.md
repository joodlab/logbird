# Django example

A small invoice app that stores its audit events in the same PostgreSQL transaction as the invoice. The data is made
up.

| File | Shows |
| --- | --- |
| `shop/settings.py` | The `LOGBIRD` settings and the app that adds the outbox table |
| `shop/audit.py` | The tenant of the signed-in user |
| `shop/views.py` | A change with its event, a refused action, the history of one invoice, and the token route for `@logbird/embed` |

## Run it

Install `logbird` from this repository, as below. It is not on PyPI, so a package with that name there is not ours.

You need Python 3.11 or newer, an empty PostgreSQL database and a Logbird server with a disposable project. From this
folder:

```sh
python -m venv .venv
. .venv/bin/activate
pip install "../../sdks/python[django]" "psycopg[binary]"

export DATABASE_URL=postgresql://user:password@localhost:5432/shop_example
export LOGBIRD_ENDPOINT=http://localhost:4601
export LOGBIRD_INGEST_KEY=<ingest key>
export LOGBIRD_READ_KEY=<read key>

python manage.py migrate
python manage.py demo
```

`demo` sends an invoice as a fictional user, delivers the event and prints the invoice's history. A new event can take a
moment to become searchable, so run it again if the list is empty.

In production, keep `python manage.py logbird_outbox` running next to the web server. Several copies may run at once.

The guide is [Logbird for Python](../../docs/sdk-python.md). `sdks/python/tests/test_django.py` tests this example.
