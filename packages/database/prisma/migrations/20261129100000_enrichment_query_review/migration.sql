BEGIN;

-- A prior filter may use either namespace as an attribute. Strip escapes for the
-- candidate check so quoted keys and _exists_ cannot bypass the hold. A dotted
-- prefix such as attr. already disambiguates the field. The worker verifies
-- candidates with the query parser before discovery or review email.
UPDATE "WebhookEndpoint"
SET "filterReviewRequired" = true,
    "filterReviewReason" = 'enrichment_query_candidate',
    "filterReviewNoticeClaimedAt" = NULL,
    "updatedAt" = GREATEST("updatedAt" + interval '1 millisecond', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
WHERE NOT "filterReviewRequired"
  AND replace("filterQuery", chr(92), '') ~* '(^|[^[:alnum:]_.])(client|geo)[.]';

-- Keep the stored query intact for rollback. The query parser projects the
-- explicit attribute spelling on read and provides the previous text for old links.
UPDATE "SavedView"
SET state = jsonb_set(state, '{legacyEnrichmentQuery}', 'true')
WHERE COALESCE(state->>'lang', 'query') = 'query'
  AND replace(state->>'q', chr(92), '') ~* '(^|[^[:alnum:]_.])(client|geo)[.]';

COMMIT;
