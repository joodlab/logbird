import { isEnrichmentQueryKey, parseQueryExpression, QueryError, queryFieldAtoms } from '@logbird/contracts';
import { prisma } from '@logbird/database';

export const ENRICHMENT_FILTER_CANDIDATE = 'enrichment_query_candidate';

function needsReview(filter: string): boolean {
  try {
    for (const atom of queryFieldAtoms(parseQueryExpression(filter))) {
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
    select: { id: true, filterQuery: true, updatedAt: true },
    orderBy: { id: 'asc' },
    take: 32,
  });
  for (const { id, filterQuery, updatedAt } of candidates) {
    await prisma.webhookEndpoint.updateMany({
      where: { ...pending, id, filterQuery, updatedAt },
      data: { filterReviewRequired: needsReview(filterQuery), filterReviewReason: null, updatedAt },
    });
  }
}
