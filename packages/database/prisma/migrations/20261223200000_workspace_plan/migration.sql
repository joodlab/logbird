-- The plan an operator assigned to a workspace (#154, #98): the name of a set of limits in the server's configuration.
-- Additive, and not read unless the operator turns plans on. No price, subscription or payment is stored.
CREATE TABLE "WorkspacePlan" (
    "organizationId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkspacePlan_pkey" PRIMARY KEY ("organizationId")
);

ALTER TABLE "WorkspacePlan" ADD CONSTRAINT "WorkspacePlan_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
