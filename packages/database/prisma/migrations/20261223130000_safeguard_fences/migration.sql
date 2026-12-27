-- Safeguards that hold against servers from before this release (#141). Every release since 0.1.0 commits
-- "Project"."exportDeleteStartedAt" before its first ClickHouse DELETE, and an "ExportLease" before its first exported
-- byte. Refusing those writes stops an old server before it does either.

-- The kind pauses Logbird's own retention. It cannot stop ClickHouse's 3650-day TTL, so it is not called a legal hold.
ALTER TABLE "ProjectSafeguard" DROP CONSTRAINT "ProjectSafeguard_kind_check";
UPDATE "ProjectSafeguard" SET "kind" = 'retention_pause' WHERE "kind" = 'legal_hold';
ALTER TABLE "ProjectSafeguard"
  ADD CONSTRAINT "ProjectSafeguard_kind_check" CHECK ("kind" IN ('retention_lock', 'retention_pause', 'export_approval')),
  -- A lock or pause is now refused while a deletion is under way, instead of being placed with a note.
  DROP COLUMN "deletionPendingAtStart";

CREATE OR REPLACE FUNCTION logbird_project_safeguard_fence() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM "ProjectSafeguard" WHERE "projectId" = OLD.id AND "releasedAt" IS NULL AND kind IN ('retention_lock', 'retention_pause')) THEN
      RAISE EXCEPTION 'logbird_project_safeguard: the project has a retention lock or pause' USING ERRCODE = 'LB423';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW."retentionDays" < OLD."retentionDays"
    AND EXISTS (SELECT 1 FROM "ProjectSafeguard" WHERE "projectId" = OLD.id AND "releasedAt" IS NULL AND kind IN ('retention_lock', 'retention_pause')) THEN
    RAISE EXCEPTION 'logbird_project_safeguard: retention cannot be lowered' USING ERRCODE = 'LB423';
  END IF;
  IF NEW."exportDeleteStartedAt" IS NOT NULL AND NEW."exportDeleteStartedAt" IS DISTINCT FROM OLD."exportDeleteStartedAt"
    AND EXISTS (SELECT 1 FROM "ProjectSafeguard" WHERE "projectId" = OLD.id AND "releasedAt" IS NULL AND kind = 'retention_pause') THEN
    RAISE EXCEPTION 'logbird_project_safeguard: retention is paused' USING ERRCODE = 'LB423';
  END IF;
  RETURN NEW;
END
$$;

-- Under a retention lock only retention may delete. It starts its "RetentionRun" in the transaction that sets the fence;
-- project deletion and sample removal set the fence alone. Deferred, because the run is written after the fence.
CREATE FUNCTION logbird_project_deletion_fence() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ProjectSafeguard" WHERE "projectId" = NEW.id AND "releasedAt" IS NULL AND kind = 'retention_lock')
    AND NOT EXISTS (
      SELECT 1 FROM "RetentionRun"
      WHERE "projectId" = NEW.id AND kind = 'retention' AND status = 'running' AND xmin = pg_current_xact_id()::xid
    ) THEN
    RAISE EXCEPTION 'logbird_project_safeguard: only retention may delete events of a locked project' USING ERRCODE = 'LB423';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER "Project_deletion_fence"
  AFTER UPDATE OF "exportDeleteStartedAt" ON "Project"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW."exportDeleteStartedAt" IS NOT NULL AND NEW."exportDeleteStartedAt" IS DISTINCT FROM OLD."exportDeleteStartedAt")
  EXECUTE FUNCTION logbird_project_deletion_fence();

-- Under export approval a lease must name an approved request. Servers from before approval never do.
ALTER TABLE "ExportLease" ADD COLUMN "evidenceRequestId" TEXT;
CREATE FUNCTION logbird_export_approval_fence() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ProjectSafeguard" WHERE "projectId" = NEW."projectId" AND "releasedAt" IS NULL AND kind = 'export_approval')
    AND NOT EXISTS (
      SELECT 1 FROM "EvidenceRequest"
      WHERE id = NEW."evidenceRequestId" AND "projectId" = NEW."projectId" AND status = 'approved'
        AND "expiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
    ) THEN
    RAISE EXCEPTION 'logbird_export_approval: exports of this project need an approved evidence request' USING ERRCODE = 'LB403';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER "ExportLease_approval_fence"
  BEFORE INSERT ON "ExportLease"
  FOR EACH ROW EXECUTE FUNCTION logbird_export_approval_fence();
