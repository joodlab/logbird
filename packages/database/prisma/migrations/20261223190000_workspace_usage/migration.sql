-- Workspace usage metering, opt-in monthly limits and worker progress (#154, #96, #66, #55).
-- Additive: new tables, plus one statement trigger on "IngestReceipt". Creating the trigger waits for running receipt
-- transactions and blocks new ones for a moment. Nothing here limits anything: a workspace is unlimited until an
-- operator sets a limit.

BEGIN;

-- When this database began to count. Usage before it is unknown, never zero.
CREATE TABLE "UsageMetering" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "startedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UsageMetering_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "UsageMetering_single_row" CHECK ("id" = 1)
);

-- Confirmed events per project and UTC day of receipt. "projectId" has no foreign key: usage outlives its project.
CREATE TABLE "WorkspaceEventDay" (
    "organizationId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "shard" SMALLINT NOT NULL,
    "events" BIGINT NOT NULL,

    CONSTRAINT "WorkspaceEventDay_pkey" PRIMARY KEY ("organizationId","day","projectId","shard")
);

-- The same count per workspace and UTC month, so a limit check reads at most eight rows.
CREATE TABLE "WorkspaceEventMonth" (
    "organizationId" TEXT NOT NULL,
    "month" DATE NOT NULL,
    "shard" SMALLINT NOT NULL,
    "events" BIGINT NOT NULL,

    CONSTRAINT "WorkspaceEventMonth_pkey" PRIMARY KEY ("organizationId","month","shard")
);

-- One row per workspace and month: the compare-and-increment that makes a query limit exact.
CREATE TABLE "WorkspaceRequestMonth" (
    "organizationId" TEXT NOT NULL,
    "month" DATE NOT NULL,
    "queries" BIGINT NOT NULL DEFAULT 0,
    "refusedQueries" BIGINT NOT NULL DEFAULT 0,
    "refusedEvents" BIGINT NOT NULL DEFAULT 0,
    "rateLimitedRequests" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "WorkspaceRequestMonth_pkey" PRIMARY KEY ("organizationId","month")
);

-- Present only for a workspace an operator gave its own limits. NULL is unlimited.
CREATE TABLE "WorkspaceLimit" (
    "organizationId" TEXT NOT NULL,
    "monthlyEvents" BIGINT,
    "monthlyQueries" BIGINT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkspaceLimit_pkey" PRIMARY KEY ("organizationId"),
    CONSTRAINT "WorkspaceLimit_not_negative" CHECK ("monthlyEvents" >= 0 AND "monthlyQueries" >= 0)
);

-- The last outcome of each scheduled worker job, written only after the worker consumed that job.
CREATE TABLE "WorkerProgress" (
    "job" TEXT NOT NULL,
    "succeededAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),

    CONSTRAINT "WorkerProgress_pkey" PRIMARY KEY ("job")
);

ALTER TABLE "WorkspaceEventDay" ADD CONSTRAINT "WorkspaceEventDay_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WorkspaceEventMonth" ADD CONSTRAINT "WorkspaceEventMonth_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WorkspaceRequestMonth" ADD CONSTRAINT "WorkspaceRequestMonth_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WorkspaceLimit" ADD CONSTRAINT "WorkspaceLimit_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- An event is counted in the statement that confirms its receipt, so it is counted exactly when, and only when, that
-- confirmation commits. A trigger covers every writer: each API replica, worker recovery and, during a rolling upgrade
-- or a rollback, servers that know nothing about metering.
--
-- A receipt is confirmed once. Retries find it confirmed. Once it has expired, a retry finds the stored event and
-- inserts a receipt that is already confirmed, which is not an UPDATE. The last condition covers a claim that turns out
-- to belong to an event an earlier, expired receipt stored: the confirmation then adopts that event's receive time.
--
-- Workspace audit streams ("ws:…") are Logbird's own records and are not counted. The shard spreads concurrent
-- confirmations of one workspace over eight rows. Nested loops are off because a cached plan made for one row would
-- compare every pair of a 1,000-event batch.
CREATE FUNCTION "logbird_meter_confirmed_events"() RETURNS trigger
LANGUAGE plpgsql
SET enable_nestloop = off
AS $$
DECLARE
    writer SMALLINT := pg_backend_pid() % 8;
BEGIN
    WITH confirmed AS MATERIALIZED (
        SELECT n."organizationId", n."projectId", n."receivedAt"::date AS day, count(*) AS events
        FROM new_receipts n
        JOIN old_receipts o ON o."projectId" = n."projectId" AND o."eventId" = n."eventId"
        WHERE o."confirmedAt" IS NULL AND n."confirmedAt" IS NOT NULL AND n."receivedAt" = o."receivedAt"
          AND n."projectId" NOT LIKE 'ws:%'
        GROUP BY 1, 2, 3
    ), daily AS (
        INSERT INTO "WorkspaceEventDay" AS d ("organizationId", "projectId", "day", "shard", "events")
        SELECT "organizationId", "projectId", day, writer, events FROM confirmed ORDER BY 1, 3, 2
        ON CONFLICT ("organizationId", "day", "projectId", "shard") DO UPDATE SET "events" = d."events" + EXCLUDED."events"
    )
    INSERT INTO "WorkspaceEventMonth" AS m ("organizationId", "month", "shard", "events")
    SELECT "organizationId", date_trunc('month', day)::date, writer, sum(events) FROM confirmed GROUP BY 1, 2 ORDER BY 1, 2
    ON CONFLICT ("organizationId", "month", "shard") DO UPDATE SET "events" = m."events" + EXCLUDED."events";
    RETURN NULL;
END
$$;

CREATE TRIGGER "IngestReceipt_meter_confirmed_events" AFTER UPDATE ON "IngestReceipt"
REFERENCING OLD TABLE AS old_receipts NEW TABLE AS new_receipts
FOR EACH STATEMENT EXECUTE FUNCTION "logbird_meter_confirmed_events"();

-- After the trigger: its table lock is held, so every later confirmation is counted.
INSERT INTO "UsageMetering" ("startedAt") VALUES (clock_timestamp() AT TIME ZONE 'UTC');

COMMIT;
