import type { AlertIncident, AlertOverview, AlertRule, UpdateAlertRule } from '@logbird/contracts';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@logbird/ui/components/ui/dropdown-menu';
import { Input } from '@logbird/ui/components/ui/input';
import { Label } from '@logbird/ui/components/ui/label';
import { SegmentedControl, SegmentedControlItem } from '@logbird/ui/components/ui/segmented-control';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@logbird/ui/components/ui/sheet';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { EllipsisIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { toast } from 'sonner';
import { HighlightedText } from '@/components/query-input/highlighted';
import { Timestamp } from '@/components/timestamp';
import {
  alertErrorText,
  alertIncidentsQuery,
  alertMutationRetry,
  alertOverviewQuery,
  alertRulesQuery,
  alertsApi,
  alertsKey,
  type IncidentStatus,
  isMuted,
} from '@/lib/api/alerts';
import { personLabel } from '@/lib/events';
import { pluralize } from '@/lib/format';
import { useOrganization } from '@/lib/organization';
import { useCan } from '@/lib/permissions';
import { placeholderKeys } from '@/lib/placeholders';
import { conditionText, evidenceSearch, incidentText, notSentText, ruleNotices } from './alert-text';
import { useAcknowledge } from './open-alerts';
import { RuleEditor } from './rule-editor';

const STATUSES: { value: IncidentStatus | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  { value: 'open', label: 'Open' },
  { value: 'resolved', label: 'Resolved' },
];
const HOUR_MS = 3_600_000;

interface RuleSheetProps {
  projectId: string;
  /** The rule to show, 'new' to create one, or null while closed. */
  rule: AlertRule | 'new' | null;
  overview: AlertOverview | undefined;
  status: IncidentStatus | undefined;
  onStatusChange: (status: IncidentStatus | undefined) => void;
  onClose: () => void;
  onCreated: (rule: AlertRule) => void;
}

/** One rule: what it watches, its settings and its alert history. Editing and deleting happen in place. */
export function RuleSheet({ rule, onClose, onCreated, ...props }: RuleSheetProps) {
  // The last rule stays on screen while the sheet slides away.
  const [shown, setShown] = useState(rule);
  if (rule && rule !== shown) setShown(rule);
  return (
    <Sheet onOpenChange={(open) => (open ? undefined : onClose())} open={rule !== null}>
      <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl" side="right">
        {shown === 'new' ? (
          <>
            <SheetHeader className="border-b pe-14">
              <SheetTitle>Create rule</SheetTitle>
            </SheetHeader>
            <RuleEditor onCancel={onClose} onSaved={onCreated} overview={props.overview} projectId={props.projectId} rule={null} />
          </>
        ) : shown ? (
          <RuleDetail key={shown.id} onDeleted={onClose} rule={shown} {...props} />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function RuleDetail({
  projectId,
  rule,
  overview,
  status,
  onStatusChange,
  onDeleted,
}: Omit<RuleSheetProps, 'rule' | 'onClose' | 'onCreated'> & { rule: AlertRule; onDeleted: () => void }) {
  const { isAdmin } = useCan();
  const [mode, setMode] = useState<'view' | 'edit' | 'delete'>('view');
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: alertsKey(projectId) });
  const update = useMutation({
    mutationFn: (body: UpdateAlertRule) => alertsApi.update(projectId, rule.id, body),
    ...alertMutationRetry,
    onSuccess: refresh,
    onError: (error) => toast.error('Could not change the rule', { description: alertErrorText(error) }),
  });
  const test = useMutation({
    mutationFn: () => alertsApi.test(projectId, rule.id),
    ...alertMutationRetry,
    onSuccess: ({ emails, webhooks }) => {
      const sentTo = [emails ? pluralize(emails, 'person', 'people') : '', webhooks ? pluralize(webhooks, 'webhook') : ''].filter(Boolean);
      toast.success(`Sending a test alert to ${sentTo.join(' and ')}`);
      return refresh();
    },
    onError: (error) => toast.error('Could not send a test alert', { description: alertErrorText(error) }),
  });
  const remove = useMutation({
    mutationFn: () => alertsApi.remove(projectId, rule.id),
    ...alertMutationRetry,
    onSuccess: () => {
      toast.success('Rule deleted');
      onDeleted();
      // The sheet stays mounted during its exit animation. Its history no longer exists.
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: alertRulesQuery(projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: alertOverviewQuery(projectId).queryKey }),
      ]);
    },
    onError: (error) => toast.error('Could not delete the rule', { description: alertErrorText(error) }),
  });

  if (mode === 'edit')
    return (
      <>
        <SheetHeader className="border-b pe-14">
          <SheetTitle>Edit rule</SheetTitle>
        </SheetHeader>
        <RuleEditor onCancel={() => setMode('view')} onSaved={() => setMode('view')} overview={overview} projectId={projectId} rule={rule} />
      </>
    );

  const hasRecipients = rule.channels.emails.length + rule.channels.webhookEndpointIds.length > 0;
  const muted = isMuted(rule);
  return (
    <>
      <SheetHeader className="border-b pe-14">
        <SheetTitle className="wrap-anywhere">{rule.name}</SheetTitle>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-8 overflow-y-auto p-4">
        <div className="flex flex-col gap-4">
          <RuleNotices
            // A change is saved and shown one at a time.
            onChange={isAdmin && !update.isPending ? update.mutate : undefined}
            rule={rule}
          />
          {rule.description ? <p className="wrap-anywhere text-sm">{rule.description}</p> : null}
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
            <dt className="text-muted-foreground">Alerts on</dt>
            <dd>{conditionText(rule)}</dd>
            {rule.kind === 'capture_health' ? null : (
              <>
                <dt className="text-muted-foreground">Events</dt>
                <dd className="min-w-0">
                  {rule.q ? (
                    <code className="wrap-anywhere font-mono text-xs">
                      <HighlightedText lang="query" value={rule.q} />
                    </code>
                  ) : (
                    'All events'
                  )}
                </dd>
              </>
            )}
            <dt className="text-muted-foreground">Sends to</dt>
            <dd className="wrap-anywhere min-w-0">
              <Recipients overview={overview} rule={rule} />
            </dd>
          </dl>
          {isAdmin && mode === 'delete' ? (
            <div className="flex flex-col gap-3" role="alert">
              <p className="text-sm">Delete this rule and its alert history? This cannot be undone.</p>
              <div className="flex gap-2">
                <Button autoFocus onClick={() => setMode('view')} size="sm" variant="outline">
                  Keep rule
                </Button>
                <Button loading={remove.isPending} onClick={() => remove.mutate()} size="sm" variant="destructive">
                  Delete rule
                </Button>
              </div>
            </div>
          ) : isAdmin ? (
            <div className="flex gap-2">
              <Button onClick={() => setMode('edit')} size="sm" variant="outline">
                Edit rule
              </Button>
              {hasRecipients ? (
                <Button loading={test.isPending} onClick={() => test.mutate()} size="sm" variant="outline">
                  Send test alert
                </Button>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button aria-label="More actions" loading={update.isPending} size="icon-sm" variant="outline" />}>
                  <EllipsisIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent className="w-auto">
                  {rule.enabled && !muted ? (
                    <>
                      <DropdownMenuItem onClick={() => update.mutate({ mutedUntil: new Date(Date.now() + HOUR_MS).toISOString() })}>
                        Mute for 1 hour
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => update.mutate({ mutedUntil: new Date(Date.now() + 24 * HOUR_MS).toISOString() })}>
                        Mute for 24 hours
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => update.mutate({ muted: true })}>Mute until unmuted</DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  {rule.enabled ? <DropdownMenuItem onClick={() => update.mutate({ enabled: false })}>Turn off</DropdownMenuItem> : null}
                  <DropdownMenuItem onClick={() => setMode('delete')} variant="destructive">
                    Delete rule
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : null}
        </div>
        <History onStatusChange={onStatusChange} projectId={projectId} rule={rule} status={status} />
      </div>
    </>
  );
}

function RuleNotices({ rule, onChange }: { rule: AlertRule; onChange?: (body: UpdateAlertRule) => void }) {
  const notices = ruleNotices(rule);
  if (!notices.length) return null;
  return (
    <ul className="flex flex-col gap-2" data-testid="rule-notices">
      {notices.map(({ key, detail, problem }) => (
        <li className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" key={key}>
          <span className={problem ? 'text-outcome-denied-foreground' : 'text-muted-foreground'}>
            {key === 'muted' && !rule.muted ? (
              <>
                Muted until <Timestamp iso={rule.mutedUntil} />
              </>
            ) : (
              detail
            )}
          </span>
          {onChange && key === 'disabled' ? (
            <Button onClick={() => onChange({ enabled: true })} size="xs" variant="outline">
              Turn on
            </Button>
          ) : null}
          {onChange && key === 'muted' ? (
            <Button onClick={() => onChange({ muted: false, mutedUntil: null })} size="xs" variant="outline">
              Unmute
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function Recipients({ rule, overview }: { rule: AlertRule; overview: AlertOverview | undefined }) {
  const { org } = useOrganization();
  const { emails, webhookEndpointIds } = rule.channels;
  if (!emails.length && !webhookEndpointIds.length) return 'No one';
  if ((emails.length && org.isPending) || (webhookEndpointIds.length && !overview)) return <Skeleton className="h-5 w-40" />;
  const names = [
    ...emails.map((id) => {
      const user = org.data?.members.find((member) => member.userId === id)?.user;
      return user ? personLabel(user) : org.data ? 'Former member' : 'A workspace member';
    }),
    ...webhookEndpointIds.map((id) => {
      const webhook = overview?.delivery.webhooks.find((endpoint) => endpoint.endpointId === id);
      return webhook ? webhook.description || 'Webhook' : 'Deleted webhook';
    }),
  ];
  return names.join(', ');
}

function History({ projectId, rule, status, onStatusChange }: Pick<RuleSheetProps, 'projectId' | 'status' | 'onStatusChange'> & { rule: AlertRule }) {
  const history = useInfiniteQuery(alertIncidentsQuery(projectId, rule.id, status));
  const acknowledge = useAcknowledge(projectId, rule.id);
  const incidents = history.data?.pages.flatMap((page) => page.data) ?? [];
  const waiting = incidents.filter((incident) => !incident.resolvedAt && !incident.acknowledgedAt).length;
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium text-sm">Alert history</h3>
        <SegmentedControl aria-label="Show alerts" role="group" size="sm">
          {STATUSES.map(({ value, label }) => (
            <SegmentedControlItem active={status === value} key={label} onClick={() => onStatusChange(value)}>
              {label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>
      {waiting > 1 ? (
        <Button className="self-start" loading={acknowledge.isPending} onClick={() => acknowledge.mutate({})} size="sm" variant="outline">
          Acknowledge all open alerts
        </Button>
      ) : null}
      {history.isPending ? (
        <div className="flex flex-col gap-2">
          {placeholderKeys(3).map((key) => (
            <Skeleton className="h-16 w-full" key={key} />
          ))}
        </div>
      ) : history.isError && !incidents.length ? (
        <ErrorState error={history.error} onRetry={() => history.refetch()} size="sm" title="Could not load the alert history" />
      ) : incidents.length === 0 ? (
        <EmptyState size="sm" title={status ? `No ${status} alerts` : 'This rule has not opened an alert'} />
      ) : (
        <ul className="divide-y" data-testid="alert-history">
          {incidents.map((incident) => (
            <HistoryRow incident={incident} key={incident.id} projectId={projectId} rule={rule} />
          ))}
        </ul>
      )}
      {history.hasNextPage ? (
        <Button className="self-start" loading={history.isFetchingNextPage} onClick={() => history.fetchNextPage()} size="sm" variant="ghost">
          Show older alerts
        </Button>
      ) : null}
    </section>
  );
}

function HistoryRow({ projectId, rule, incident }: { projectId: string; rule: AlertRule; incident: AlertIncident }) {
  const id = useId();
  const [note, setNote] = useState<string | null>(null);
  const acknowledge = useAcknowledge(projectId, rule.id);
  const events = evidenceSearch(incident);
  const open = !incident.resolvedAt;
  const notSent = notSentText(incident, rule);
  return (
    <li className="flex flex-col gap-1.5 py-3 first:pt-0">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-3">
          <span className="font-medium">{incidentText(incident, rule.comparator === '<')}</span>
          {incident.groupKey === null ? null : <span className="wrap-anywhere font-mono text-xs">{incident.groupKey}</span>}
        </span>
        <span className="text-muted-foreground text-xs">
          <Timestamp iso={incident.openedAt} />
          {open ? (
            ', still open'
          ) : (
            <>
              {' '}
              to <Timestamp iso={incident.resolvedAt} />
            </>
          )}
        </span>
      </div>
      {incident.acknowledgedAt ? (
        <p className="wrap-anywhere text-muted-foreground text-sm">
          Acknowledged{incident.acknowledgedBy ? ` by ${personLabel(incident.acknowledgedBy)}` : ''}
          {incident.acknowledgeNote ? `: ${incident.acknowledgeNote}` : ''}
        </p>
      ) : null}
      {notSent ? <p className="text-muted-foreground text-sm">{notSent}</p> : null}
      {note === null ? (
        <div className="flex flex-wrap gap-2 empty:hidden">
          {events ? (
            <Button render={<Link params={{ projectId }} search={events} to="/p/$projectId/events" />} size="xs" variant="outline">
              View events
            </Button>
          ) : null}
          {open && !incident.acknowledgedAt ? (
            <Button onClick={() => setNote('')} size="xs" variant="outline">
              Acknowledge
            </Button>
          ) : null}
        </div>
      ) : (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            acknowledge.mutate({ incidentIds: [incident.id], note: note.trim() || undefined }, { onSuccess: () => setNote(null) });
          }}
        >
          <Label htmlFor={id}>Note (optional)</Label>
          <Input autoFocus id={id} maxLength={1000} onChange={(event) => setNote(event.target.value)} value={note} />
          <div className="flex gap-2">
            <Button loading={acknowledge.isPending} size="sm" type="submit">
              Acknowledge
            </Button>
            <Button onClick={() => setNote(null)} size="sm" type="button" variant="ghost">
              Cancel
            </Button>
          </div>
        </form>
      )}
    </li>
  );
}
