import {
  apiKeySchema,
  compileQuestion,
  explicitAttributeQuery,
  isChangePairField,
  isEnrichmentQueryKey,
  projectSchema,
  QueryError,
  type SavedView as SavedViewResponse,
  savedViewSchema,
  supportQuestionSchema,
  usesChangePairs,
} from '@logbird/contracts';
import type { ApiKey, Project, SavedView } from '@logbird/database';

type Creator = { createdBy: { id: string; name: string; email: string } | null };
export const serializeProject = (project: Project) =>
  projectSchema.parse({
    ...project,
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
    lastEventAt: null,
    eventsLast24h: 0,
  });
export const serializeKey = (key: ApiKey & Creator) =>
  apiKeySchema.parse({
    ...key,
    createdBy: key.createdBy ? { ...key.createdBy, name: key.createdBy.name || key.createdBy.email } : null,
    createdAt: key.createdAt.toISOString(),
    lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
    lastUsedUserAgent: key.lastUsedUserAgent ?? null,
    replacesKeyId: key.replacesKeyId ?? null,
    revokedAt: key.revokedAt?.toISOString() ?? null,
    kind: key.scope ? 'scoped-read' : key.kind,
    scope: key.scope ?? null,
    embedOrigins: key.embedOrigins,
    expiresAt: key.expiresAt?.toISOString() ?? null,
  });
/** Without `changePairs`, a stored view's `change.before` and `change.after` are attribute names, as up to 0.6.1. */
export const storedViewState = (state: SavedViewResponse['state']) =>
  state.q && state.lang !== 'sql' && usesChangePairs(state.q) ? { ...state, changePairs: true } : state;
/**
 * A view keeps its question only while the question still asks the stored query. After the query for a question changes,
 * the older view runs what it always ran and no longer claims to be that question.
 */
function withCurrentQuestion(state: SavedView['state']): SavedView['state'] {
  if (!state || typeof state !== 'object' || Array.isArray(state) || state.question === undefined) return state;
  const question = supportQuestionSchema.safeParse(state.question);
  if (question.success && compileQuestion(question.data).q === state.q) return state;
  const { question: _, ...rest } = state;
  return rest;
}
export const serializeView = (view: SavedView & Creator) => {
  const saved = savedViewSchema.parse({
    ...view,
    state: withCurrentQuestion(view.state),
    createdBy: view.createdBy ? { ...view.createdBy, name: view.createdBy.name || view.createdBy.email } : null,
    createdAt: view.createdAt.toISOString(),
  });
  const { state } = view;
  const q = saved.state.q;
  if (!q || saved.state.lang === 'sql' || !state || typeof state !== 'object' || Array.isArray(state) || state.changePairs === true) return saved;
  try {
    // What 0.6.x servers returned, and so what their links carry, when the enrichment migration marked the view.
    const enriched = state.legacyEnrichmentQuery === true ? explicitAttributeQuery(q, isEnrichmentQueryKey) : q;
    const current = explicitAttributeQuery(enriched, isChangePairField);
    if (current === q) return saved;
    const legacyQueries = [...new Set([q, enriched])].filter((text) => text !== current);
    return { ...saved, legacyQuery: q, legacyQueries, state: { ...saved.state, q: current } };
  } catch (error) {
    if (error instanceof QueryError) return saved; // Previously unparseable views still report their original error.
    throw error;
  }
};
export const creatorSelect = { createdBy: { select: { id: true, name: true, email: true } } } as const;
