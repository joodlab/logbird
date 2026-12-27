import { createFileRoute } from '@tanstack/react-router';
import { useCallback } from 'react';
import { z } from 'zod';
import { EntityProfile } from '@/components/entities/entity-profile';
import type { RecordChangesState } from '@/components/entities/record-change-history';
import { DEFAULT_COLUMNS } from '@/components/explorer/columns';
import type { ExplorerState } from '@/components/explorer/explorer';
import { entityProfileQuery } from '@/lib/api/queries';
import { DEFAULT_RANGE, isValidRange } from '@/lib/range';
import { useRange } from '@/lib/use-range';

export const Route = createFileRoute('/_authed/_workspace/p/$projectId/records/$entityId')({
  validateSearch: z.object({
    q: z.string().optional(),
    ev: z.string().optional(),
    live: z.boolean().optional(),
    targetType: z.string().optional(),
    // The history's Changes view: the moment shown, the earlier one it is compared with, the open field and the environment.
    view: z.literal('changes').optional().catch(undefined),
    at: z.iso.datetime().optional().catch(undefined),
    since: z.iso.datetime().optional().catch(undefined),
    field: z.string().optional(),
    env: z.string().optional(),
  }),
  staticData: { crumb: 'Records', range: true, keepChosenRange: true },
  loaderDeps: ({ search }) => ({ range: search.range, targetType: search.targetType }),
  loader: ({ context, params, deps }) => {
    const range = deps.range && isValidRange(deps.range) ? deps.range : DEFAULT_RANGE;
    context.queryClient.prefetchQuery(entityProfileQuery(params.projectId, 'target', params.entityId, range, deps.targetType));
  },
  head: () => ({ meta: [{ title: 'Record · Logbird' }] }),
  component: ProfilePage,
});

function ProfilePage() {
  const { projectId, entityId } = Route.useParams();
  const search = Route.useSearch();
  const { range } = useRange();
  const navigate = Route.useNavigate();
  const onChange = useCallback(
    (patch: Partial<ExplorerState>) =>
      navigate({
        replace: Object.keys(patch).every((k) => k === 'ev'),
        search: (prev) => ({
          ...prev,
          ...('q' in patch ? { q: patch.q || undefined } : {}),
          ...('ev' in patch ? { ev: patch.ev } : {}),
          ...('live' in patch ? { live: patch.live || undefined } : {}),
          // Histogram zoom and range changes are the reader's choice: keep them, even when equal to the default.
          ...('range' in patch ? { range: patch.range } : {}),
        }),
      }),
    [navigate],
  );
  const onChangesChange = useCallback(
    ({ open, ...patch }: RecordChangesState & { open?: boolean }) =>
      navigate({
        // Opening a field or an event is a look, not a step back in history.
        replace: Object.keys(patch).every((k) => k === 'ev' || k === 'field') && open === undefined,
        search: (prev) => ({ ...prev, ...patch, ...(open === undefined ? {} : { view: open ? ('changes' as const) : undefined }) }),
      }),
    [navigate],
  );
  return (
    <EntityProfile
      changes={{
        open: search.view === 'changes',
        state: { at: search.at, since: search.since, field: search.field, env: search.env, ev: search.ev },
        onChange: onChangesChange,
      }}
      entityId={entityId}
      onTimelineChange={onChange}
      projectId={projectId}
      section="records"
      targetType={search.targetType}
      timeline={{ q: search.q ?? '', range, columns: DEFAULT_COLUMNS, ev: search.ev, live: Boolean(search.live) }}
    />
  );
}
