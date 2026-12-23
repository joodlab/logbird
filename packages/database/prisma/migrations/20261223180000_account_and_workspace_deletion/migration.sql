-- Account deletion (#354) and workspace deletion that purges ClickHouse first (#373). Additive: one nullable column, two
-- new tables, and triggers that do nothing until a workspace's deletion is requested.

-- AlterTable
ALTER TABLE "organization" ADD COLUMN "deletionRequestedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "WorkspaceDeletion" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "projectsTotal" INTEGER NOT NULL,
    "projectsDeleted" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
    "leaseUntil" TIMESTAMP(3),
    "lastError" TEXT,

    CONSTRAINT "WorkspaceDeletion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccountDeletion" (
    "userId" TEXT NOT NULL,
    "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccountDeletion_pkey" PRIMARY KEY ("userId")
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceDeletion_organizationId_key" ON "WorkspaceDeletion"("organizationId");

-- CreateIndex
CREATE INDEX "WorkspaceDeletion_status_nextAttemptAt_idx" ON "WorkspaceDeletion"("status", "nextAttemptAt");

ALTER TABLE "WorkspaceDeletion" ADD CONSTRAINT "WorkspaceDeletion_status_check" CHECK (
  "status" IN ('pending', 'running', 'failed', 'completed') AND ("status" = 'completed') = ("completedAt" IS NOT NULL)
);

-- Once deletion is requested, nothing new may join the workspace, whatever code path writes it (better-auth, a console
-- request already past its checks, an API from before this release). The request takes the organization row FOR UPDATE
-- before it reads the safeguards; this takes it FOR KEY SHARE. So a row either commits before the request and is seen by
-- it, or waits and is refused: a safeguard can never slip in between the check and the first deleted event.
CREATE FUNCTION logbird_workspace_deletion_fence() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  workspace_id text;
  requested timestamp;
BEGIN
  IF TG_TABLE_NAME IN ('ApiKey', 'ProjectSafeguard') THEN
    SELECT "organizationId" INTO workspace_id FROM "Project" WHERE id = NEW."projectId";
  ELSE
    workspace_id := NEW."organizationId";
  END IF;
  SELECT "deletionRequestedAt" INTO requested FROM organization WHERE id = workspace_id FOR KEY SHARE;
  IF requested IS NOT NULL THEN
    RAISE EXCEPTION 'logbird_workspace_deleting: this workspace is being deleted' USING ERRCODE = 'LB424';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "Project_workspace_deletion_fence" BEFORE INSERT OR UPDATE OF "organizationId" ON "Project"
  FOR EACH ROW EXECUTE FUNCTION logbird_workspace_deletion_fence();
CREATE TRIGGER "member_workspace_deletion_fence" BEFORE INSERT OR UPDATE OF "organizationId" ON member
  FOR EACH ROW EXECUTE FUNCTION logbird_workspace_deletion_fence();
CREATE TRIGGER "invitation_workspace_deletion_fence" BEFORE INSERT ON invitation
  FOR EACH ROW EXECUTE FUNCTION logbird_workspace_deletion_fence();
CREATE TRIGGER "InviteLink_workspace_deletion_fence" BEFORE INSERT ON "InviteLink"
  FOR EACH ROW EXECUTE FUNCTION logbird_workspace_deletion_fence();
CREATE TRIGGER "ApiKey_workspace_deletion_fence" BEFORE INSERT ON "ApiKey"
  FOR EACH ROW EXECUTE FUNCTION logbird_workspace_deletion_fence();
CREATE TRIGGER "ProjectSafeguard_workspace_deletion_fence" BEFORE INSERT ON "ProjectSafeguard"
  FOR EACH ROW EXECUTE FUNCTION logbird_workspace_deletion_fence();
