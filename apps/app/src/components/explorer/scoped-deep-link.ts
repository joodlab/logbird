import type { AuditEvent } from '@logbird/contracts';
import { ApiRequestError } from '@/lib/api/errors';
import { andQuery, formatTerm } from '@/lib/query-language';

/**
 * The search that proves a deep-linked event (`?ev=`) belongs to a scoped history (an entity page's `baseQuery`): its
 * exact id, constrained by the locked filter as one group, searched over the history's range. '' when there is no scope
 * (the project Explorer looks the event up by id alone) or no id.
 */
export function scopedDeepLinkQuery(baseQuery: string | undefined, id: string | undefined): string {
  const base = baseQuery?.trim() ?? '';
  if (!base || !id) return '';
  return andQuery(base, formatTerm('id', id));
}

/** The event with exactly this id among a membership search's rows, if the search found it. */
export function deepLinkMatch(pages: readonly { data: readonly AuditEvent[] }[] | undefined, id: string | undefined): AuditEvent | undefined {
  if (!id || !pages) return undefined;
  for (const page of pages) {
    const hit = page.data.find((e) => e.id === id);
    if (hit) return hit;
  }
  return undefined;
}

/** The sheet's state for a linked event the history's search settled without: it is not in this history and range. */
export const NOT_IN_HISTORY = new ApiRequestError(404, 'not_found', 'Event not found in this history');
