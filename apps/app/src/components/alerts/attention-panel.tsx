import { Panel } from '@logbird/ui/components/page-header';
import { ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { alertOverviewQuery, alertRulesQuery } from '@/lib/api/alerts';
import { deliveryProblems } from '@/lib/api/capture-health';
import { pluralize } from '@/lib/format';
import { DeliveryProblems } from './delivery-problems';
import { OpenAlerts } from './open-alerts';

/** On the project overview: alerts nobody has acknowledged and delivery problems. Nothing when there are none. */
export function AttentionPanel({ projectId }: { projectId: string }) {
  const overview = useQuery(alertOverviewQuery(projectId));
  const rules = useQuery(alertRulesQuery(projectId));
  const failed = overview.isError ? overview : rules.isError ? rules : null;
  if (failed && !(overview.data && rules.data))
    return (
      <Panel title="Needs attention">
        <ErrorState error={failed.error} onRetry={() => failed.refetch()} size="sm" title="Could not load alerts" />
      </Panel>
    );
  if (!overview.data || !rules.data) return null;
  const incidents = overview.data.incidents.latest.filter((incident) => !incident.acknowledgedAt);
  const problems = deliveryProblems(overview.data, rules.data);
  // The overview lists only the newest open alerts.
  const unlisted = overview.data.incidents.unacknowledged - incidents.length;
  if (!incidents.length && !problems.length && unlisted <= 0) return null;
  return (
    <Panel
      actions={
        <Button render={<Link params={{ projectId }} to="/p/$projectId/alerts" />} size="xs" variant="ghost">
          View alerts
        </Button>
      }
      bodyClassName="divide-y"
      title="Needs attention"
    >
      {incidents.length ? <OpenAlerts incidents={incidents} projectId={projectId} rules={rules.data} /> : null}
      {unlisted > 0 ? <p className="px-4 py-2.5 text-muted-foreground text-sm">{pluralize(unlisted, 'older alert')} not acknowledged</p> : null}
      {problems.length ? <DeliveryProblems problems={problems} projectId={projectId} /> : null}
    </Panel>
  );
}
