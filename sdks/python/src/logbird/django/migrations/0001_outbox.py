from django.db import migrations
from django.db.backends.base.schema import BaseDatabaseSchemaEditor
from django.db.migrations.state import StateApps

from logbird.outbox import DEFAULT_TABLE, outbox_table_sql


def create(_: StateApps, schema_editor: BaseDatabaseSchemaEditor) -> None:
    # Other databases of a project get no table, and `enqueue` refuses them.
    if schema_editor.connection.vendor == "postgresql":
        for statement in outbox_table_sql():
            schema_editor.execute(statement)


def drop(_: StateApps, schema_editor: BaseDatabaseSchemaEditor) -> None:
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(f'DROP TABLE "{DEFAULT_TABLE}"')


class Migration(migrations.Migration):
    initial = True
    operations = [migrations.RunPython(create, drop)]
