-- Alert rules, incidents, their messages, and producer capture-health reports (#139). Additive only.
BEGIN;
-- AlterTable
ALTER TABLE "WebhookDelivery" ADD COLUMN     "alertNotificationId" TEXT;

-- CreateTable
CREATE TABLE "AlertRule" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "kind" TEXT NOT NULL,
    "q" TEXT NOT NULL DEFAULT '',
    "condition" JSONB NOT NULL,
    "cooldownMinutes" INTEGER NOT NULL,
    "emailUserIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "webhookEndpointIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "muted" BOOLEAN NOT NULL DEFAULT false,
    "mutedUntil" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "activeFrom" TIMESTAMP(3) NOT NULL,
    "armedAt" TIMESTAMP(3),
    "evaluatedThrough" TIMESTAMP(3),
    "lastEvaluatedAt" TIMESTAMP(3),
    "lastMatchAt" TIMESTAMP(3),
    "observedFrom" TIMESTAMP(3),
    "evaluationError" TEXT,
    "channelError" TEXT,

    CONSTRAINT "AlertRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AlertIncident" (
    "id" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "groupKey" TEXT,
    "openKey" TEXT,
    "openedAt" TIMESTAMP(3) NOT NULL,
    "resolvedAt" TIMESTAMP(3),
    "resolvedReason" TEXT,
    "openValue" DOUBLE PRECISION NOT NULL,
    "peakValue" DOUBLE PRECISION NOT NULL,
    "lastValue" DOUBLE PRECISION NOT NULL,
    "expectedValue" DOUBLE PRECISION,
    "captureProblem" TEXT,
    "clearCount" INTEGER NOT NULL DEFAULT 0,
    "sampleEventIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "evidenceFrom" TIMESTAMP(3) NOT NULL,
    "evidenceTo" TIMESTAMP(3) NOT NULL,
    "notifiedAt" TIMESTAMP(3),
    "suppressedReason" TEXT,
    "acknowledgedAt" TIMESTAMP(3),
    "acknowledgedById" TEXT,
    "acknowledgeNote" TEXT,

    CONSTRAINT "AlertIncident_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AlertNotification" (
    "id" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "body" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AlertNotification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AlertEmail" (
    "id" TEXT NOT NULL,
    "notificationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "AlertEmail_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CaptureHealthReport" (
    "projectId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "checkedAt" TIMESTAMP(3),
    "report" JSONB,

    CONSTRAINT "CaptureHealthReport_pkey" PRIMARY KEY ("projectId","source")
);

-- CreateIndex
CREATE INDEX "AlertRule_projectId_idx" ON "AlertRule"("projectId");

-- CreateIndex
CREATE INDEX "AlertRule_enabled_projectId_idx" ON "AlertRule"("enabled", "projectId");

-- CreateIndex
CREATE UNIQUE INDEX "AlertIncident_openKey_key" ON "AlertIncident"("openKey");

-- CreateIndex
CREATE INDEX "AlertIncident_ruleId_openedAt_id_idx" ON "AlertIncident"("ruleId", "openedAt", "id");

-- CreateIndex
CREATE INDEX "AlertIncident_ruleId_notifiedAt_idx" ON "AlertIncident"("ruleId", "notifiedAt");

-- CreateIndex
CREATE INDEX "AlertIncident_resolvedAt_idx" ON "AlertIncident"("resolvedAt");

-- CreateIndex
CREATE INDEX "AlertNotification_ruleId_type_createdAt_idx" ON "AlertNotification"("ruleId", "type", "createdAt");

-- CreateIndex
CREATE INDEX "AlertNotification_createdAt_idx" ON "AlertNotification"("createdAt");

-- CreateIndex
CREATE INDEX "AlertEmail_status_nextAttemptAt_idx" ON "AlertEmail"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "AlertEmail_projectId_createdAt_idx" ON "AlertEmail"("projectId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AlertEmail_notificationId_userId_key" ON "AlertEmail"("notificationId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "WebhookDelivery_alertNotificationId_endpointId_key" ON "WebhookDelivery"("alertNotificationId", "endpointId");

-- AddForeignKey
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_alertNotificationId_fkey" FOREIGN KEY ("alertNotificationId") REFERENCES "AlertNotification"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertIncident" ADD CONSTRAINT "AlertIncident_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "AlertRule"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertIncident" ADD CONSTRAINT "AlertIncident_acknowledgedById_fkey" FOREIGN KEY ("acknowledgedById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertNotification" ADD CONSTRAINT "AlertNotification_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "AlertRule"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertEmail" ADD CONSTRAINT "AlertEmail_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "AlertNotification"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaptureHealthReport" ADD CONSTRAINT "CaptureHealthReport_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
