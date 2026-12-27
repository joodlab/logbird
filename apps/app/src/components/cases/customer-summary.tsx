import type { CaseDetail } from '@logbird/contracts';
import { CopyButton } from '@logbird/ui/components/copy-button';
import { ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { useQuery } from '@tanstack/react-query';
import { customerSummaryQuery, supportSettingsQuery } from '@/lib/api/cases';
import { useCan } from '@/lib/permissions';
import { VALUE_WITHHELD_LABELS, WITHHELD_LABELS } from './case-copy';

/**
 * What can be told to the customer. The text holds only the workspace's own wording and Logbird's fixed sentences, never
 * a name, an id or a note from an event; the list under it tells staff what was left out and why.
 */
export function CustomerSummaryPanel({ projectId, detail, onEditWording }: { projectId: string; detail: CaseDetail; onEditWording: () => void }) {
  const summary = useQuery(customerSummaryQuery(projectId, detail.id));
  const settings = useQuery(supportSettingsQuery(projectId));
  const can = useCan();
  if (summary.isPending) return <Skeleton aria-busy="true" className="h-40 w-full" />;
  if (summary.isError)
    return <ErrorState error={summary.error} onRetry={() => summary.refetch()} size="sm" title="Could not build the customer summary" />;
  const { customer, review } = summary.data;
  const noWording = settings.data?.customerPolicy.actions.length === 0;
  const leftOut = review.withheld.length + review.valuesWithheld.length;
  return (
    <div className="flex flex-col gap-5">
      {noWording ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm" data-testid="no-customer-wording">
          <p>
            No customer wording is set for this project, so the summary describes nothing.
            {can.isAdmin ? '' : ' A workspace owner or admin can set it.'}
          </p>
          {can.isAdmin ? (
            <Button onClick={onEditWording} size="sm" variant="outline">
              Set customer wording
            </Button>
          ) : null}
        </div>
      ) : null}
      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h2 className="font-medium text-sm">Text for the customer</h2>
          <div className="flex flex-wrap items-center gap-2">
            {can.isAdmin && !noWording ? (
              <Button onClick={onEditWording} size="sm" variant="ghost">
                Edit customer wording
              </Button>
            ) : null}
            <CopyButton label="Copy text" showLabel size="sm" value={customer.text} variant="outline" />
          </div>
        </div>
        <p className="wrap-anywhere whitespace-pre-wrap rounded-xl border bg-card px-4 py-3 text-sm shadow-xs" data-testid="customer-text">
          {customer.text}
        </p>
      </section>
      {leftOut ? (
        <section className="flex flex-col gap-2" data-testid="customer-left-out">
          <h2 className="font-medium text-sm">Left out of the text</h2>
          <ul className="flex flex-col gap-1 text-sm">
            {review.withheld.map((entry, index) => (
              // the list is read once and never reordered, and one event can be listed more than once
              <li className="flex min-w-0 flex-wrap items-baseline gap-x-2" key={`${entry.eventId}\n${index}`}>
                <code className="truncate font-mono text-xs">{entry.eventId}</code>
                <span className="text-muted-foreground">{WITHHELD_LABELS[entry.reason]}</span>
              </li>
            ))}
            {review.valuesWithheld.map((entry, index) => (
              // one event can change the same field twice, for the same reason
              <li className="flex min-w-0 flex-wrap items-baseline gap-x-2" key={`${entry.eventId}\n${entry.field}\n${index}`}>
                <code className="truncate font-mono text-xs">{entry.eventId}</code>
                <span className="text-muted-foreground">
                  The value of <code className="font-mono text-xs">{entry.field}</code>: {VALUE_WITHHELD_LABELS[entry.reason]}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
