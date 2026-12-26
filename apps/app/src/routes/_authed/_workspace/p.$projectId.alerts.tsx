import { PageHeader, Panel } from '@logbird/ui/components/page-header';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { BellIcon } from 'lucide-react';
import { z } from 'zod';
import { DeliveryProblems } from '@/components/alerts/delivery-problems';
import { OpenAlerts } from '@/components/alerts/open-alerts';
import { RuleList } from '@/components/alerts/rule-list';
import { RuleSheet } from '@/components/alerts/rule-sheet';
import { alertOverviewQuery, alertRulesQuery } from '@/lib/api/alerts';
import { deliveryProblems } from '@/lib/api/capture-health';
import { formatNumber } from '@/lib/format';
import { useCan } from '@/lib/permissions';
import { useConsoleZone } from '@/lib/time-zone';

const NEW_RULE = 'new';

export const Route = createFileRoute('/_authed/_workspace/p/$projectId/alerts')({
  validateSearch: z.object({
    /** The open rule, or `new` for the form that creates one. */
    rule: z.string().optional().catch(undefined),
    /** Which alerts of the open rule's history show; absent = all. */
    status: z.enum(['open', 'resolved']).optional().catch(undefined),
  }),
  staticData: { crumb: 'Alerts' },
  loader: ({ context, params }) => {
    context.queryClient.prefetchQuery(alertOverviewQuery(params.projectId));
    context.queryClient.prefetchQuery(alertRulesQuery(params.projectId));
  },
  head: () => ({ meta: [{ title: 'Alerts · Logbird' }] }),
  component: AlertsPage,
});

function AlertsPage() {
  useConsoleZone(); // Times read the console zone: re-render when the reader switches it.
  const { projectId } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const { isAdmin } = useCan();
  const overviewQuery = useQuery(alertOverviewQuery(projectId));
  const rulesQuery = useQuery(alertRulesQuery(projectId));
  const overview = overviewQuery.data;
  const rules = rulesQuery.data;
  const create = (
    <Button render={<Link params={{ projectId }} search={(prev) => ({ ...prev, rule: NEW_RULE })} to="/p/$projectId/alerts" />} size="sm">
      Create rule
    </Button>
  );

  if (!overview || !rules) {
    const failed = overviewQuery.isError ? overviewQuery : rulesQuery.isError ? rulesQuery : null;
    return (
      <div className="flex flex-col gap-5 p-4 sm:p-6">
        <PageHeader title="Alerts" />
        {failed ? (
          <ErrorState error={failed.error} onRetry={() => failed.refetch()} title="Could not load alerts" />
        ) : (
          <Skeleton className="h-72 w-full rounded-xl" />
        )}
      </div>
    );
  }

  const { open, latest } = overview.incidents;
  const problems = deliveryProblems(overview, rules);
  const selected = search.rule === NEW_RULE ? (isAdmin ? NEW_RULE : null) : (rules.find((rule) => rule.id === search.rule) ?? null);
  const close = () => navigate({ search: (prev) => ({ ...prev, rule: undefined, status: undefined }) });
  return (
    <div className="flex flex-col gap-5 p-4 sm:p-6">
      <PageHeader actions={isAdmin && rules.length ? create : undefined} title="Alerts" />
      {search.rule && !selected && search.rule !== NEW_RULE ? (
        <p className="text-muted-foreground text-sm" role="status">
          This rule was deleted.
        </p>
      ) : null}
      {latest.length ? (
        <Panel title="Open alerts">
          <OpenAlerts incidents={latest} projectId={projectId} rules={rules} />
          {open > latest.length ? (
            <p className="border-t px-4 py-2.5 text-muted-foreground text-sm">
              The newest {latest.length} of {formatNumber(open)}. Open a rule to see all of its alerts.
            </p>
          ) : null}
        </Panel>
      ) : null}
      {problems.length ? (
        <Panel title="Delivery problems">
          <DeliveryProblems problems={problems} projectId={projectId} />
        </Panel>
      ) : null}
      {rules.length ? (
        <Panel title="Rules">
          <RuleList projectId={projectId} rules={rules} />
        </Panel>
      ) : (
        <EmptyState
          description={isAdmin ? 'A rule sends an alert when events match, spike or stop.' : 'An owner or admin can create alert rules.'}
          icon={BellIcon}
          title="No alert rules"
        >
          {isAdmin ? create : null}
        </EmptyState>
      )}
      <RuleSheet
        onClose={close}
        onCreated={(rule) => navigate({ search: (prev) => ({ ...prev, rule: rule.id }), replace: true })}
        onStatusChange={(status) => navigate({ search: (prev) => ({ ...prev, status }), replace: true })}
        overview={overview}
        projectId={projectId}
        rule={selected}
        status={search.status}
      />
    </div>
  );
}
