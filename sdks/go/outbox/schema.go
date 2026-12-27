package outbox

import (
	"errors"
	"fmt"
	"regexp"
)

// DefaultTable is the table used when Config.Table is empty.
const DefaultTable = "logbird_outbox"

var tableName = regexp.MustCompile(`^(?:([a-z_][a-z0-9_]{0,62})\.)?([a-z_][a-z0-9_]{0,40})$`)

func parseTable(table string) (name, quoted string, err error) {
	if table == "" {
		table = DefaultTable
	}
	match := tableName.FindStringSubmatch(table)
	if match == nil {
		return "", "", errors.New("outbox: the table must be a lowercase name of at most 41 characters, optionally with a schema")
	}
	if match[1] != "" {
		return match[2], `"` + match[1] + `"."` + match[2] + `"`, nil
	}
	return match[2], `"` + match[2] + `"`, nil
}

// SchemaSQL returns the statements that create the table. Add them to your own migrations: this package never changes
// your schema. The table is the one of the TypeScript package @logbird/outbox, so either can drain it.
func SchemaSQL(table string) (string, error) {
	name, quoted, err := parseTable(table)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf(`CREATE TABLE %[2]s (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The event id and its exact JSON text. Never updated.
  id text NOT NULL CONSTRAINT "%[1]s_id_key" UNIQUE,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'pending' CONSTRAINT "%[1]s_state_check" CHECK (state IN ('pending', 'delivered', 'rejected')),
  -- When the event may be sent next. While lease_token is set, when that lease expires.
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token text,
  attempts integer NOT NULL DEFAULT 0,
  last_attempt_at timestamptz,
  last_error text,
  last_status integer,
  settled_at timestamptz,
  -- Ingest warning codes from the receipt of a delivered event, comma separated.
  warnings text,
  reject_code text,
  resolved_at timestamptz,
  corrected_by text,
  dismiss_reason text
);
CREATE INDEX "%[1]s_pending_idx" ON %[2]s (available_at, seq) WHERE state = 'pending';
CREATE INDEX "%[1]s_delivered_idx" ON %[2]s (settled_at, seq) WHERE state = 'delivered';
CREATE INDEX "%[1]s_rejected_idx" ON %[2]s (seq) WHERE state = 'rejected';
`, name, quoted), nil
}
