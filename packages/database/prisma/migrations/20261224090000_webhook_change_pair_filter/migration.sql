-- The filterQuery text last saved with change.before and change.after as field and value pairs. A stored filter without
-- its own text here keeps the earlier meaning, attribute names, so no filter needs a rewrite or a review. A server from
-- before this column never writes it: whatever filter it saves differs from this text and is read the earlier way.
ALTER TABLE "WebhookEndpoint" ADD COLUMN "changePairFilter" TEXT;
