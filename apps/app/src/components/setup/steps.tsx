import { CONSOLE_TEST_EVENT_SOURCE, type ProjectSetup, type SetupStep, type SetupStepId } from '@logbird/contracts';
import { cn } from '@logbird/ui/lib/utils';
import { CheckIcon, CircleAlertIcon } from 'lucide-react';
import { formatRelative, formatRetention, pluralize } from '@/lib/format';

/** Anchor on the Setup page for each step (`/p/$projectId/setup#first-event`). */
export const stepAnchor = (id: SetupStepId) => id.replace(/_/g, '-');

export interface StepCopy {
  title: string;
  /** One line under the title; reflects live state (counts, percentages, last event…). */
  detail: string;
  /** Primary action label (the action itself lives on the Setup page section). */
  action: string;
}

/**
 * The first event was the console's test event and nothing has come from the backend yet. The first-event step counts
 * the test event (it shows that Logbird receives events); every later fact counts only events the backend sends, so say
 * which is which.
 */
export function onlyConsoleTest(setup: ProjectSetup): boolean {
  return setup.ingest.firstEvent?.source === CONSOLE_TEST_EVENT_SOURCE && !setup.ingest.lastEventAt;
}

/** Title, live one-liner and call to action for each checklist step. */
export function stepCopy(id: SetupStepId, setup: ProjectSetup, status: SetupStep['status']): StepCopy {
  const done = status === 'done';
  switch (id) {
    case 'ingest_key':
      return {
        title: 'Create an ingest key',
        detail: done ? `${pluralize(setup.ingest.activeIngestKeys, 'active ingest key')}.` : 'Your backend sends events with this key.',
        action: done ? 'Manage keys' : 'Create key',
      };
    case 'first_event':
      return {
        title: 'Send your first event',
        detail: done
          ? `${onlyConsoleTest(setup) ? 'Test event' : 'First event'} received ${formatRelative(setup.ingest.firstEventAt)}.`
          : status === 'attention'
            ? 'Sample events do not count. Send one event from your backend.'
            : 'Any JSON object with an action is a valid event.',
        action: done ? 'View event' : 'Send event',
      };
    case 'recent_events':
      return {
        title: 'Keep sending events',
        detail: done
          ? `${pluralize(setup.ingest.eventsLast24h, 'event')} from your backend in the last 24 hours.`
          : setup.ingest.lastEventAt
            ? `Nothing from your backend in the last 24 hours. The last event came ${formatRelative(setup.ingest.lastEventAt)}.`
            : onlyConsoleTest(setup)
              ? 'No events from your backend yet. The test event does not count.'
              : 'Send events from the code paths that change data, so they arrive every day.',
        action: 'Check ingestion',
      };
    case 'envelope':
      return {
        title: 'Send the recommended fields',
        detail:
          setup.envelope.sampledEvents === 0
            ? `Reach ${setup.envelope.target}% average conformance. It is measured once events arrive.`
            : // "Real": sample data never counts here, while the Overview KPI averages every event in its range.
              `Real events average ${Math.round(setup.envelope.avgConformance)}% conformance (target ${setup.envelope.target}%).`,
        action: done ? 'Review fields' : 'See what is missing',
      };
    case 'operation_id':
      return {
        title: 'Group work with operationId',
        detail: done
          ? `${Math.round(setup.operations.coverage * 100)}% of recent events carry context.operationId.`
          : 'Link a request, the jobs it queued and every record they changed into one operation.',
        action: 'Learn how',
      };
    case 'retention':
      return {
        title: 'Review retention',
        detail: done
          ? `Events are kept for ${formatRetention(setup.retention.retentionDays)}.`
          : `Events older than ${formatRetention(setup.retention.retentionDays)} are permanently deleted. Confirm that fits your policy.`,
        action: done ? 'Change' : 'Review',
      };
    case 'read_key':
      return {
        title: 'Create a read key',
        detail: done ? `${pluralize(setup.readKeys.active, 'active read key')}.` : 'Lets your product show history to its own users.',
        action: done ? 'Manage keys' : 'Create key',
      };
    case 'teammate':
      return {
        title: 'Invite a teammate',
        detail: done
          ? `${pluralize(setup.team.members, 'member')}${setup.team.pendingInvitations ? `, ${setup.team.pendingInvitations} pending` : ''}.`
          : 'Invite the people who investigate changes with you.',
        action: done ? 'Manage members' : 'Invite',
      };
    default:
      return { title: id, detail: '', action: 'Open' };
  }
}

export const STATUS_LABEL: Record<SetupStep['status'], string> = { done: 'Done', todo: 'To do', attention: 'Needs attention' };

/** done = filled check, todo = dashed ring, attention = amber alert. */
export function StepStatusIcon({ status, className }: { status: SetupStep['status']; className?: string }) {
  if (status === 'done')
    return (
      <span
        aria-label={STATUS_LABEL.done}
        className={cn('flex size-5 shrink-0 items-center justify-center rounded-full bg-outcome-success text-white', className)}
        role="img"
      >
        <CheckIcon className="size-3" strokeWidth={3} />
      </span>
    );
  if (status === 'attention')
    return (
      <span aria-label={STATUS_LABEL.attention} className={cn('flex size-5 shrink-0 items-center justify-center', className)} role="img">
        <CircleAlertIcon className="size-5 text-outcome-denied" />
      </span>
    );
  return (
    <span
      aria-label={STATUS_LABEL.todo}
      className={cn('flex size-5 shrink-0 rounded-full border-[1.5px] border-muted-foreground/40 border-dashed', className)}
      role="img"
    />
  );
}

/** Circular progress for compact spots (sidebar, collapsed card). */
export function ProgressRing({ done, total, size = 16, className }: { done: number; total: number; size?: number; className?: string }) {
  const stroke = Math.max(2, size / 8);
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const ratio = total ? done / total : 0;
  return (
    <svg aria-hidden className={cn('-rotate-90 shrink-0', className)} height={size} viewBox={`0 0 ${size} ${size}`} width={size}>
      <circle className="stroke-muted-foreground/20" cx={size / 2} cy={size / 2} fill="none" r={r} strokeWidth={stroke} />
      <circle
        className="stroke-brand transition-[stroke-dashoffset] duration-500"
        cx={size / 2}
        cy={size / 2}
        fill="none"
        r={r}
        strokeDasharray={c}
        strokeDashoffset={c * (1 - ratio)}
        strokeLinecap="round"
        strokeWidth={stroke}
      />
    </svg>
  );
}

/** Thin linear bar used by the card and the Setup page header. */
export function ProgressBar({ done, total, className }: { done: number; total: number; className?: string }) {
  return (
    <div
      aria-label={`${done} of ${total} setup steps done`}
      aria-valuemax={total}
      aria-valuemin={0}
      aria-valuenow={done}
      className={cn('h-1.5 overflow-hidden rounded-full bg-muted', className)}
      role="progressbar"
    >
      <div className="h-full rounded-full bg-brand transition-[width] duration-500" style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
    </div>
  );
}
