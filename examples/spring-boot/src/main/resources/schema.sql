CREATE TABLE IF NOT EXISTS booking (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  room text NOT NULL,
  night date NOT NULL,
  status text NOT NULL CHECK (status IN ('held', 'confirmed')),
  door_code text,
  version integer NOT NULL DEFAULT 1,
  -- Checked at COMMIT, after the audit event was written: the transaction then takes both back.
  CONSTRAINT booking_room_night_once EXCLUDE (tenant_id WITH =, room WITH =, night WITH =)
    WHERE (status = 'confirmed') DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE IF NOT EXISTS logbird_outbox (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The event id and its exact redacted JSON. Never updated.
  id text NOT NULL UNIQUE,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'rejected')),
  -- When the event may be sent next. While lease_token is set, when that lease expires.
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token text,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  last_status integer,
  settled_at timestamptz,
  -- Warning codes of a delivered event, comma separated.
  warnings text,
  reject_code text
);
CREATE INDEX IF NOT EXISTS logbird_outbox_pending_idx ON logbird_outbox (available_at, seq) WHERE state = 'pending';
