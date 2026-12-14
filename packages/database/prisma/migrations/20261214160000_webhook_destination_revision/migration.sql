-- An in-flight 410 applies to a specific destination and enablement, even across mixed API versions.
BEGIN;
ALTER TABLE "WebhookEndpoint" ADD COLUMN "destinationRevision" INTEGER NOT NULL DEFAULT 0;

CREATE FUNCTION bump_webhook_destination_revision() RETURNS trigger AS $$
BEGIN
  NEW."destinationRevision" := OLD."destinationRevision" + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER webhook_destination_revision
BEFORE UPDATE OF url, enabled ON "WebhookEndpoint"
FOR EACH ROW WHEN (OLD.url IS DISTINCT FROM NEW.url OR OLD.enabled IS DISTINCT FROM NEW.enabled)
EXECUTE FUNCTION bump_webhook_destination_revision();
COMMIT;
