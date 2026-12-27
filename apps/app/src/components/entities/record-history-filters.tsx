import type { AuditEvent } from '@logbird/contracts';
import { Button } from '@logbird/ui/components/ui/button';
import { useQuery } from '@tanstack/react-query';
import { XIcon } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import { current } from '@/lib/api/current';
import { facetQuery } from '@/lib/api/queries';
import { changeFieldLabel } from '@/lib/change-values';
import { applyHistoryFilter, historyFilterTerms, removeHistoryFilter } from '@/lib/history-filters';
import { ALL_RANGE } from '@/lib/range';

export function RecordHistoryFilters({
  projectId,
  baseQuery,
  live,
  query,
  rows,
  onChange,
  focusFallback,
  fieldFilters = true,
  missingTenant = false,
}: {
  projectId: string;
  baseQuery: string;
  live: boolean;
  query: string;
  rows: readonly AuditEvent[];
  onChange: (query: string) => void;
  /** Where focus goes when the last chip is removed and the bar unmounts with it, leaving nothing here to focus. */
  focusFallback?: () => HTMLElement | null | undefined;
  /** False where the field filters of `query` do not apply (the Changes view lists every field). */
  fieldFilters?: boolean;
  /** The comparison needs a tenant because some events name one and others do not. */
  missingTenant?: boolean;
}) {
  const facets = useQuery({ ...facetQuery(projectId, 'tenant', ALL_RANGE, baseQuery, 100), refetchInterval: live ? 15_000 : false });
  const data = current(facets);
  const selectedTenant = historyFilterTerms(query, 'tenant')[0]?.value ?? undefined;
  const tenants = useMemo(() => historyTenants(data?.values ?? [], rows, selectedTenant), [data, rows, selectedTenant]);
  const showTenants = tenants.length > 1 || selectedTenant || missingTenant;
  const fields = fieldFilters ? [...new Set(historyFilterTerms(query, 'changes.field').map((term) => term.value ?? ''))] : [];
  // A chip removed with the keyboard unmounts with focus on it: move focus to the chip now in its place, the one
  // before it, or a tenant choice; when the bar unmounts with its last chip, to `focusFallback`. Never to <body> (#407).
  const container = useRef<HTMLDivElement>(null);
  const refocus = useRef<{ index: number; count: number } | null>(null);
  useEffect(() => {
    const pending = refocus.current;
    // Only once the chip is gone: renders before the new query arrives still show it.
    if (!pending || fields.length >= pending.count) return;
    refocus.current = null;
    // The reader moved focus elsewhere while the query updated: leave it there.
    if (document.activeElement && document.activeElement !== document.body) return;
    const root = container.current;
    const target =
      root?.querySelectorAll<HTMLElement>('[data-field-chip]')[Math.min(pending.index, fields.length - 1)] ??
      root?.querySelector<HTMLElement>('[aria-pressed="true"]') ??
      root?.querySelector<HTMLElement>('button') ??
      focusFallback?.();
    target?.focus();
  });
  // While a tenant is chosen it is always offered, so the filter can be cleared here even when the other tenants are
  // unknown (the facet failed and the loaded rows are all this tenant's).
  if (!showTenants && fields.length === 0 && !facets.isError) return null;

  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-2 border-b px-4 py-3 text-xs" ref={container}>
      {showTenants ? (
        <>
          {missingTenant ? (
            <p className="text-muted-foreground">Some events have no tenant. Choose a tenant to compare its changes.</p>
          ) : tenants.length > 1 && !selectedTenant ? (
            <p className="text-muted-foreground">This record ID appears in more than one tenant. Choose a tenant to see its history.</p>
          ) : null}
          <fieldset aria-label="Filter history by tenant" className="flex max-h-28 min-w-0 flex-wrap items-center gap-1.5 overflow-auto p-0.5">
            {tenants.map(({ id, name, showId }) => (
              <Button
                aria-pressed={selectedTenant === id}
                className="max-w-full"
                key={id}
                onClick={() => onChange(selectedTenant === id ? removeHistoryFilter(query, 'tenant', id) : applyHistoryFilter(query, 'tenant', id))}
                size="xs"
                title={id}
                variant={selectedTenant === id ? 'secondary' : 'outline'}
              >
                <bdi className="truncate">{name}</bdi>
                {showId ? <bdi className="min-w-0 truncate font-mono">{id}</bdi> : null}
              </Button>
            ))}
          </fieldset>
          {data && data.otherCount > 0 ? <p className="text-muted-foreground">Use the tenant filter to find more tenants.</p> : null}
        </>
      ) : null}
      {facets.isError ? (
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <span>Couldn’t load the full list of tenants.</span>
          <Button disabled={facets.isFetching} onClick={() => facets.refetch()} size="xs" variant="outline">
            Retry
          </Button>
        </div>
      ) : null}
      {fields.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-muted-foreground">Field history</span>
          {fields.map((field, index) => (
            <Button
              aria-label={`Remove field filter for ${changeFieldLabel(field)}`}
              className="max-w-full"
              data-field-chip=""
              key={field}
              onClick={(event) => {
                if (event.currentTarget.contains(document.activeElement)) refocus.current = { index, count: fields.length };
                onChange(removeHistoryFilter(query, 'changes.field', field));
              }}
              size="xs"
              title={field}
              variant="secondary"
            >
              <bdi className="truncate font-mono">{changeFieldLabel(field)}</bdi>
              <XIcon />
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The tenants a record history offers: the facet's, then any only the loaded rows name (arrivals the facet has not seen,
 * or every tenant when the facet failed), then the chosen tenant if neither names it. Names shared by two tenants show
 * the id too.
 */
export function historyTenants(
  facetValues: readonly { value: string; label?: string }[],
  rows: readonly Pick<AuditEvent, 'tenant'>[],
  selected?: string,
): { id: string; name: string; showId: boolean }[] {
  const byId = new Map<string, string>();
  for (const { value, label } of facetValues) if (value) byId.set(value, label || value);
  for (const { tenant } of rows) if (tenant?.id && !byId.has(tenant.id)) byId.set(tenant.id, tenant.name || tenant.id);
  if (selected && !byId.has(selected)) byId.set(selected, selected);
  const names = new Map<string, number>();
  for (const name of byId.values()) names.set(name, (names.get(name) ?? 0) + 1);
  return [...byId].map(([id, name]) => ({ id, name, showId: (names.get(name) ?? 0) > 1 }));
}
