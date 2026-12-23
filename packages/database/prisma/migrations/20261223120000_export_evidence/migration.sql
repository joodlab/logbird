-- Signed export manifests, project safeguards and evidence requests (#141). Additive: four new tables and one trigger on
-- "Project" that does nothing until a project has an active safeguard.

-- CreateTable
CREATE TABLE "ExportManifest" (
    "exportId" TEXT NOT NULL,
    "namespace" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "apiKeyId" TEXT,
    "viewerTokenId" TEXT,
    "kid" TEXT NOT NULL,
    "jws" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExportManifest_pkey" PRIMARY KEY ("exportId")
);

-- CreateTable
CREATE TABLE "ProjectSafeguard" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletionPendingAtStart" BOOLEAN NOT NULL DEFAULT false,
    "releaseRequestedById" TEXT,
    "releaseRequestedByName" TEXT,
    "releaseRequestedAt" TIMESTAMP(3),
    "releasedById" TEXT,
    "releasedByName" TEXT,
    "releasedAt" TIMESTAMP(3),

    CONSTRAINT "ProjectSafeguard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EvidenceRequest" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "scheduleId" TEXT,
    "format" TEXT NOT NULL,
    "from" TIMESTAMP(3) NOT NULL,
    "to" TIMESTAMP(3) NOT NULL,
    "q" TEXT NOT NULL DEFAULT '',
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "requestedById" TEXT NOT NULL,
    "requestedByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedById" TEXT,
    "decidedByName" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "expiresAt" TIMESTAMP(3),
    "lastExportId" TEXT,
    "lastExportedAt" TIMESTAMP(3),

    CONSTRAINT "EvidenceRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EvidenceSchedule" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "cadence" TEXT NOT NULL,
    "format" TEXT NOT NULL,
    "q" TEXT NOT NULL DEFAULT '',
    "reason" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nextRunAt" TIMESTAMP(3),
    "disabledReason" TEXT,

    CONSTRAINT "EvidenceSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ExportManifest_organizationId_createdAt_idx" ON "ExportManifest"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "ProjectSafeguard_projectId_releasedAt_kind_idx" ON "ProjectSafeguard"("projectId", "releasedAt", "kind");

-- CreateIndex
CREATE INDEX "EvidenceRequest_projectId_createdAt_idx" ON "EvidenceRequest"("projectId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "EvidenceRequest_scheduleId_from_key" ON "EvidenceRequest"("scheduleId", "from");

-- CreateIndex
CREATE INDEX "EvidenceSchedule_projectId_idx" ON "EvidenceSchedule"("projectId");

-- CreateIndex
CREATE INDEX "EvidenceSchedule_nextRunAt_idx" ON "EvidenceSchedule"("nextRunAt");

-- AddForeignKey
ALTER TABLE "ProjectSafeguard" ADD CONSTRAINT "ProjectSafeguard_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EvidenceRequest" ADD CONSTRAINT "EvidenceRequest_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EvidenceSchedule" ADD CONSTRAINT "EvidenceSchedule_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Two-person rules, whatever code path writes the row.
ALTER TABLE "ProjectSafeguard"
  ADD CONSTRAINT "ProjectSafeguard_kind_check" CHECK ("kind" IN ('retention_lock', 'legal_hold', 'export_approval')),
  ADD CONSTRAINT "ProjectSafeguard_release_check" CHECK (
    "releasedAt" IS NULL
    OR ("releasedById" IS NOT NULL AND "releaseRequestedById" IS NOT NULL AND "releasedById" <> "releaseRequestedById")
  );
ALTER TABLE "EvidenceRequest"
  ADD CONSTRAINT "EvidenceRequest_status_check" CHECK ("status" IN ('pending', 'approved', 'rejected', 'canceled')),
  ADD CONSTRAINT "EvidenceRequest_approval_check" CHECK (
    "status" <> 'approved' OR ("decidedById" IS NOT NULL AND "decidedById" <> "requestedById" AND "expiresAt" IS NOT NULL)
  );

-- The backstop behind the application's own checks. It covers scripts, a workspace delete that cascades to its projects,
-- and an API or worker from before this release: every destructive path sets "exportDeleteStartedAt" before its first
-- ClickHouse DELETE, so refusing that write under a legal hold stops the path with every event still stored.
-- A safeguard is placed under the exclusive project lock those paths hold, so this read cannot race one being placed.
CREATE FUNCTION logbird_project_safeguard_fence() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM "ProjectSafeguard" WHERE "projectId" = OLD.id AND "releasedAt" IS NULL AND kind IN ('retention_lock', 'legal_hold')) THEN
      RAISE EXCEPTION 'logbird_project_safeguard: the project is locked or on legal hold' USING ERRCODE = 'LB423';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW."retentionDays" < OLD."retentionDays"
    AND EXISTS (SELECT 1 FROM "ProjectSafeguard" WHERE "projectId" = OLD.id AND "releasedAt" IS NULL AND kind IN ('retention_lock', 'legal_hold')) THEN
    RAISE EXCEPTION 'logbird_project_safeguard: retention cannot be lowered' USING ERRCODE = 'LB423';
  END IF;
  IF NEW."exportDeleteStartedAt" IS NOT NULL AND NEW."exportDeleteStartedAt" IS DISTINCT FROM OLD."exportDeleteStartedAt"
    AND EXISTS (SELECT 1 FROM "ProjectSafeguard" WHERE "projectId" = OLD.id AND "releasedAt" IS NULL AND kind = 'legal_hold') THEN
    RAISE EXCEPTION 'logbird_project_safeguard: a legal hold stops event deletion' USING ERRCODE = 'LB423';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "Project_safeguard_fence"
  BEFORE DELETE OR UPDATE OF "retentionDays", "exportDeleteStartedAt" ON "Project"
  FOR EACH ROW EXECUTE FUNCTION logbird_project_safeguard_fence();
