import type { AlertIncident, AlertRule } from '@logbird/contracts';
import { Button } from '@logbird/ui/components/ui/button';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronRightIcon } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { toast } from 'sonner';
import { Timestamp } from '@/components/timestamp';
import { alertErrorText, alertsApi, alertsKey } from '@/lib/api/alerts';
import { personLabel } from '@/lib/events';
import { evidenceSearch, incidentText } from './alert-text';

/** Rows shown before "Show more". */
const SUMMARY = 5;

export function useAcknowledge(projectId: string, ruleId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { incidentIds?: string[]; note?: string }) => alertsApi.acknowledge(projectId, ruleId, body),
    // Awaited, so the button stays pending until the lists show who acknowledged it.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: alertsKey(projectId) }),
    onError: (error) => toast.error('Could not acknowledge the alert', { description: alertErrorText(error) }),
  });
}

/** Open alerts, newest first. A row opens the events behind the alert, or its rule when there are no events to show. */
export function OpenAlerts({ projectId, incidents, rules }: { projectId: string; incidents: AlertIncident[]; rules: readonly AlertRule[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? incidents : incidents.slice(0, SUMMARY);
  return (
    <>
      <ul className="divide-y" data-testid="open-alerts">
        {shown.map((incident) => (
          <OpenAlertRow
            below={rules.find((rule) => rule.id === incident.rule.id)?.comparator === '<'}
            incident={incident}
            key={incident.id}
            projectId={projectId}
          />
        ))}
      </ul>
      {shown.length < incidents.length ? <ShowMore onClick={() => setAll(true)}>Show {incidents.length - shown.length} more</ShowMore> : null}
    </>
  );
}

export function ShowMore({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <div className="px-2 pb-2">
      <Button onClick={onClick} size="sm" variant="ghost">
        {children}
      </Button>
    </div>
  );
}

function OpenAlertRow({ projectId, incident, below }: { projectId: string; incident: AlertIncident; below: boolean }) {
  const acknowledge = useAcknowledge(projectId, incident.rule.id);
  return (
    <li className="relative flex flex-col gap-2 px-4 py-2.5 transition-colors focus-within:bg-muted/50 hover:bg-muted/50 sm:flex-row sm:items-center sm:gap-4">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 pe-6 sm:pe-0">
        <IncidentLink className="truncate font-medium text-sm outline-none after:absolute after:inset-0" incident={incident} projectId={projectId}>
          {incident.rule.name}
        </IncidentLink>
        <span className="flex min-w-0 flex-wrap gap-x-3 text-muted-foreground text-sm">
          <span>{incidentText(incident, below)}</span>
          {incident.groupKey === null ? null : <span className="min-w-0 truncate font-mono text-xs leading-5">{incident.groupKey}</span>}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-4 text-muted-foreground text-xs">
        {/* Above the row's link, so its tooltip and the button stay reachable. */}
        <Timestamp className="relative" format="relative" iso={incident.openedAt} />
        {incident.acknowledgedAt ? (
          <span className="max-w-48 truncate">Acknowledged{incident.acknowledgedBy ? ` by ${personLabel(incident.acknowledgedBy)}` : ''}</span>
        ) : (
          <Button
            aria-label={`Acknowledge ${incident.rule.name}`}
            className="relative"
            loading={acknowledge.isPending}
            onClick={() => acknowledge.mutate({ incidentIds: [incident.id] })}
            size="xs"
            variant="outline"
          >
            Acknowledge
          </Button>
        )}
        <ChevronRightIcon aria-hidden className="size-4 max-sm:absolute max-sm:end-4 max-sm:top-3 rtl:rotate-180" />
      </span>
    </li>
  );
}

function IncidentLink({ projectId, incident, ...props }: { projectId: string; incident: AlertIncident; className: string; children: ReactNode }) {
  const events = evidenceSearch(incident);
  return events ? (
    <Link params={{ projectId }} search={events} to="/p/$projectId/events" {...props} />
  ) : (
    <Link params={{ projectId }} search={{ rule: incident.rule.id }} to="/p/$projectId/alerts" {...props} />
  );
}
