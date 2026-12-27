import { isEnrichmentQueryKey, parseQueryExpression, QueryError, queryFieldAtoms, storedWebhookFilter } from '@logbird/contracts';
import { prisma } from '@logbird/database';

export const ENRICHMENT_FILTER_CANDIDATE = 'enrichment_query_candidate';

type StoredFilter = Parameters<typeof storedWebhookFilter>[0];

function needsReview(filter: StoredFilter): boolean {
  try {
    for (const atom of queryFieldAtoms(parseQueryExpression(storedWebhookFilter(filter)))) {
      if (isEnrichmentQueryKey(atom.field)) return true;
    }
    return false;
  } catch (error) {
    if (error instanceof QueryError) return true;
    throw error;
  }
}

export async function resolveEnrichmentFilterHolds(projectId?: string) {
  const pending = { filterReviewRequired: true, filterReviewReason: ENRICHMENT_FILTER_CANDIDATE };
  const candidates = await prisma.webhookEndpoint.findMany({
    where: { ...pending, projectId },
    select: { id: true, filterQuery: true, changePairFilter: true, updatedAt: true },
    orderBy: { id: 'asc' },
    take: 32,
  });
  for (const { id, filterQuery, changePairFilter, updatedAt } of candidates) {
    await prisma.webhookEndpoint.updateMany({
      where: { ...pending, id, filterQuery, changePairFilter, updatedAt },
      data: { filterReviewRequired: needsReview({ filterQuery, changePairFilter }), filterReviewReason: null, updatedAt },
    });
  }
}
