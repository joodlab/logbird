# FastAPI and SQLAlchemy example

A small invoice API that stores its audit events in the same PostgreSQL transaction as the invoice, and sends them from
a background thread. The data is made up. Everything is in `invoices_api.py`.

## Run it

Install `logbird` from this repository, as below. It is not on PyPI, so a package with that name there is not ours.

You need Python 3.11 or newer, an empty PostgreSQL database and a Logbird server with a disposable project. From this
folder:

```sh
python -m venv .venv
. .venv/bin/activate
pip install "../../sdks/python[fastapi,sqlalchemy]" "psycopg[binary]" uvicorn

export DATABASE_URL=postgresql+psycopg://user:password@localhost:5432/invoices_example
export LOGBIRD_ENDPOINT=http://localhost:4601
export LOGBIRD_INGEST_KEY=<ingest key>
export LOGBIRD_READ_KEY=<read key>

python invoices_api.py
uvicorn --factory invoices_api:app --port 8000
```

The first command creates the tables, one fictional user and one invoice. In another terminal:

```sh
curl -X POST -H "Authorization: Bearer fictional-ana" http://localhost:8000/invoices/1/send
curl -H "Authorization: Bearer fictional-ana" http://localhost:8000/invoices/1/history
```

A new event can take a moment to become searchable.

The guide is [Logbird for Python](../../docs/sdk-python.md). `sdks/python/tests/test_fastapi.py` tests this example.
