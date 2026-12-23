-- Support cases: investigations tied to one tenant and environment, who may open them, the event ids they rest on and an
-- append-only history. New tables only; nothing existing changes. Event content is never stored here, so ClickHouse
-- retention also ends what a case can show.
-- CreateTable
CREATE TABLE "InvestigationCase" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "recordType" TEXT,
    "recordId" TEXT,
    "ticketRef" TEXT,
    "question" JSONB,
    "status" TEXT NOT NULL DEFAULT 'open',
    "visibility" TEXT NOT NULL DEFAULT 'restricted',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdById" TEXT,
    "creatorMemberId" TEXT,
    "assigneeMemberId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InvestigationCase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CaseGrant" (
    "caseId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "access" TEXT NOT NULL,

    CONSTRAINT "CaseGrant_pkey" PRIMARY KEY ("caseId","memberId")
);

-- CreateTable
CREATE TABLE "CaseEvidence" (
    "caseId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "forCustomer" BOOLEAN NOT NULL DEFAULT false,
    "addedById" TEXT,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CaseEvidence_pkey" PRIMARY KEY ("caseId","eventId")
);

-- CreateTable
CREATE TABLE "CaseHistory" (
    "id" BIGSERIAL NOT NULL,
    "caseId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "actorId" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "details" JSONB NOT NULL,

    CONSTRAINT "CaseHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportSettings" (
    "projectId" TEXT NOT NULL,
    "ticketUrlTemplate" TEXT,
    "customerPolicy" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupportSettings_pkey" PRIMARY KEY ("projectId")
);

-- CreateIndex
CREATE INDEX "InvestigationCase_projectId_createdAt_id_idx" ON "InvestigationCase"("projectId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "InvestigationCase_projectId_ticketRef_idx" ON "InvestigationCase"("projectId", "ticketRef");

-- CreateIndex
CREATE INDEX "InvestigationCase_creatorMemberId_idx" ON "InvestigationCase"("creatorMemberId");

-- CreateIndex
CREATE INDEX "InvestigationCase_assigneeMemberId_idx" ON "InvestigationCase"("assigneeMemberId");

-- CreateIndex
CREATE INDEX "CaseGrant_memberId_idx" ON "CaseGrant"("memberId");

-- CreateIndex
CREATE INDEX "CaseHistory_caseId_id_idx" ON "CaseHistory"("caseId", "id");

-- AddForeignKey
ALTER TABLE "InvestigationCase" ADD CONSTRAINT "InvestigationCase_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestigationCase" ADD CONSTRAINT "InvestigationCase_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestigationCase" ADD CONSTRAINT "InvestigationCase_creatorMemberId_fkey" FOREIGN KEY ("creatorMemberId") REFERENCES "member"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvestigationCase" ADD CONSTRAINT "InvestigationCase_assigneeMemberId_fkey" FOREIGN KEY ("assigneeMemberId") REFERENCES "member"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseGrant" ADD CONSTRAINT "CaseGrant_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "InvestigationCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseGrant" ADD CONSTRAINT "CaseGrant_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "member"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseEvidence" ADD CONSTRAINT "CaseEvidence_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "InvestigationCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseEvidence" ADD CONSTRAINT "CaseEvidence_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseHistory" ADD CONSTRAINT "CaseHistory_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "InvestigationCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseHistory" ADD CONSTRAINT "CaseHistory_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportSettings" ADD CONSTRAINT "SupportSettings_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "InvestigationCase" ADD CONSTRAINT "InvestigationCase_status_check" CHECK ("status" IN ('open', 'resolved'));
ALTER TABLE "InvestigationCase" ADD CONSTRAINT "InvestigationCase_visibility_check" CHECK ("visibility" IN ('restricted', 'project'));
ALTER TABLE "InvestigationCase" ADD CONSTRAINT "InvestigationCase_record_check" CHECK (("recordType" IS NULL) = ("recordId" IS NULL));
ALTER TABLE "CaseGrant" ADD CONSTRAINT "CaseGrant_access_check" CHECK ("access" IN ('view', 'edit'));
