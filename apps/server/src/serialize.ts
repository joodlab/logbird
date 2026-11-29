import {
  apiKeySchema,
  isEnrichmentQueryKey,
  parseQueryExpression,
  projectSchema,
  type QueryAtom,
  QueryError,
  quoteQueryValue,
  REQUEST_LIMITS,
  savedViewSchema,
} from '@logbird/contracts';
import type { ApiKey, Project, SavedView } from '@logbird/database';

type Creator = { createdBy: { id: string; name: string; email: string } | null };
export const serializeProject = (project: Project) =>
  projectSchema.parse({
    ...project,
    createdAt: project.createdAt.toISOString(),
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
export const serializeView = (view: SavedView & Creator) => {
  const saved = savedViewSchema.parse({
    ...view,
    createdBy: view.createdBy ? { ...view.createdBy, name: view.createdBy.name || view.createdBy.email } : null,
    createdAt: view.createdAt.toISOString(),
  });
  const { state } = view;
  const q = saved.state.q;
  if (
    !q ||
    saved.state.lang === 'sql' ||
    !state ||
    typeof state !== 'object' ||
    Array.isArray(state) ||
    state.legacyEnrichmentQuery !== true ||
    Buffer.byteLength(q) > REQUEST_LIMITS.queryBytes
  )
    return saved;
  const original = q;
  const fields: { start: number; end: number; text: string }[] = [];
  function collect(atom: QueryAtom) {
    if (atom.kind === 'group') {
      for (const terms of atom.expression) for (const term of terms) collect(term.atom);
    } else if (atom.kind === 'not') collect(atom.operand);
    else if (atom.kind === 'field' && isEnrichmentQueryKey(atom.field)) {
      const field = atom.value.kind === 'presence' ? atom.value.token : atom.key;
      const raw = original.slice(field.start, field.end);
      const key = `attr.${atom.field}`;
      fields.push({ start: field.start, end: field.end, text: /^["/]/.test(raw) ? quoteQueryValue(key) : key });
    }
  }
  try {
    for (const terms of parseQueryExpression(q)) for (const term of terms) collect(term.atom);
  } catch (error) {
    if (error instanceof QueryError) return saved; // Previously unparseable views still report their original error.
    throw error;
  }
  if (!fields.length) return saved;
  let rewritten = q;
  for (const field of fields.reverse()) rewritten = rewritten.slice(0, field.start) + field.text + rewritten.slice(field.end);
  return { ...saved, legacyQuery: q, state: { ...saved.state, q: rewritten } };
};
export const creatorSelect = { createdBy: { select: { id: true, name: true, email: true } } } as const;
