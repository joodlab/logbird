import { EntityChip } from '@logbird/ui/components/entity-chip';
import { PageHeader } from '@logbird/ui/components/page-header';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { useConfirm } from '@logbird/ui/components/ui/confirm';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { ArrowRightIcon, BookmarkIcon, LinkIcon, Rows3Icon, Trash2Icon } from 'lucide-react';
import { toast } from 'sonner';
import { SqlBadge } from '@/components/explorer/explorer-toolbar';
import { HighlightedText } from '@/components/query-input/highlighted';

import { ViewLabelChips } from '@/components/views/view-label-chips';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { keys, meQuery, viewsQuery } from '@/lib/api/queries';
import { creatorLabel } from '@/lib/events';
import { useCan } from '@/lib/permissions';
import { placeholderKeys } from '@/lib/placeholders';
import { askedQuestion, questionText } from '@/lib/query-questions';
import { rangeLabel } from '@/lib/range';
import { useConsoleZone } from '@/lib/time-zone';
import { useCopyViewLink, viewSearch } from '@/lib/views';

export const Route = createFileRoute('/_authed/_workspace/p/$projectId/views')({
  staticData: { crumb: 'Saved views' },
  loader: ({ context, params }) => context.queryClient.prefetchQuery(viewsQuery(params.projectId)),
  head: () => ({ meta: [{ title: 'Saved views · Logbird' }] }),
  component: ViewsPage,
});

function ViewsPage() {
  useConsoleZone(); // Range labels and times read the console zone: re-render when the reader switches it.
  const { projectId } = Route.useParams();
  const views = useQuery(viewsQuery(projectId));
  const me = useQuery(meQuery());
  const { isAdmin } = useCan();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const copyLink = useCopyViewLink();
  const remove = useMutation({
    mutationFn: (id: string) => api.views.remove(projectId, id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [...keys.project(projectId), 'views'] }),
    onError: (error) => toast.error('Could not delete the view', { description: errorMessage(error) }),
  });

  return (
    <div className="flex flex-col gap-5 p-4 sm:p-6">
      <PageHeader
        actions={
          views.data?.length ? (
            <Button render={<Link params={{ projectId }} to="/p/$projectId/events" />} size="sm" variant="outline">
              <Rows3Icon />
              Open explorer
            </Button>
          ) : null
        }

        title="Saved views"
      />
      {views.isPending ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {placeholderKeys(6).map((k) => (
            <Skeleton className="h-36 rounded-xl" key={k} />
          ))}
        </div>
      ) : views.isError ? (
        <ErrorState error={views.error} onRetry={() => views.refetch()} />
      ) : views.data.length === 0 ? (
        <div className="rounded-xl border border-dashed">
          <EmptyState
            description="Search in the explorer, then choose “Save view”. Everyone in the workspace can open it."
            icon={BookmarkIcon}
            title="No saved views yet"
          >
            <Button render={<Link params={{ projectId }} to="/p/$projectId/events" />} size="sm">
              Open explorer
            </Button>
          </EmptyState>
        </div>
      ) : (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-2 xl:grid-cols-3">
          {views.data.map((view) => {
            const lang = view.state.lang ?? 'query';
            const question = askedQuestion(view.state.q ?? '', lang, view.state.question);
            const text = question && questionText(question);
            // Members delete their own views; owners and admins delete any.
            const canDelete = isAdmin || (view.createdBy !== null && view.createdBy.id === me.data?.user.id);
            return (
              <li
                className="group relative flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs transition-colors hover:border-foreground/20"
                key={view.id}
              >
                <div className="flex min-w-0 items-start justify-between gap-2">
                  {/* The link covers its card; the copy and delete buttons sit above it. */}
                  <Link
                    className="flex min-w-0 flex-1 flex-col gap-0.5 outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring/50"
                    params={{ projectId }}
                    search={viewSearch(view)}
                    to="/p/$projectId/events"
                  >
                    <span className="flex min-w-0 items-center gap-2 font-medium">
                      <span className="truncate">{view.name}</span>
                      {lang === 'sql' ? <SqlBadge /> : null}
                    </span>
                    {view.description ? <span className="line-clamp-2 text-muted-foreground text-sm">{view.description}</span> : null}
                    {text && text !== view.name ? <span className="line-clamp-2 text-muted-foreground text-sm">{text}</span> : null}
                  </Link>
                  <div className="relative z-10 flex shrink-0 items-center gap-0.5">
                    <Button
                      aria-label={`Copy link to ${view.name}`}
                      className="text-muted-foreground hover:text-foreground"
                      data-testid="copy-view-link"
                      onClick={() => copyLink(projectId, view)}
                      size="xs"
                      variant="ghost"
                    >
                      <LinkIcon />
                      Copy link
                    </Button>
                    {canDelete ? (
                      <Button
                        aria-label={`Delete ${view.name}`}
                        className="text-muted-foreground hover:text-destructive"
                        onClick={async () => {
                          const ok = await confirm({
                            title: `Delete “${view.name}”?`,
                            description: 'The view disappears for everyone in the workspace. Events are not affected.',
                            confirmLabel: 'Delete view',
                            destructive: true,
                          });
                          if (ok) remove.mutate(view.id);
                        }}
                        size="icon-xs"
                        title="Delete view"
                        variant="ghost"
                      >
                        <Trash2Icon />
                      </Button>
                    ) : null}
                  </div>
                </div>
                <ViewLabelChips labels={view.state.labels} lang={lang} q={view.state.q} />
                <code className="block min-w-0 truncate font-mono text-[12px]">
                  {view.state.q ? (
                    <HighlightedText lang={lang} value={view.state.q} />
                  ) : (
                    <span className="font-sans text-muted-foreground">All events</span>
                  )}
                </code>
                <div className="mt-auto flex min-w-0 items-center gap-3 text-muted-foreground text-xs">
                  <span className="shrink-0">{rangeLabel(view.state.range ?? '24h')}</span>
                  {view.createdBy && creatorLabel(view.createdBy) ? (
                    <EntityChip className="min-w-0" id={view.createdBy.id} name={creatorLabel(view.createdBy)} />
                  ) : null}
                  <ArrowRightIcon aria-hidden className="ms-auto size-3.5 shrink-0 rtl:rotate-180" />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
