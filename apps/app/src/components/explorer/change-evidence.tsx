import type { AuditEvent } from '@logbird/contracts';
import { Badge } from '@logbird/ui/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@logbird/ui/components/ui/tooltip';

const COMMIT_EXCEPTION = {
  rolled_back: { label: 'Rolled back', detail: 'The source reported that this change was undone.' },
  unknown: { label: 'Not confirmed', detail: 'The source could not tell whether this change was saved.' },
} as const;

/** The record this change was stated for, and its commit state only when that is not a plain commit. */
export function ChangeEvidence({ change, targets }: { change: AuditEvent['changes'][number]; targets: AuditEvent['targets'] }) {
  const { record, commit } = change;
  const exception = commit && commit.state !== 'committed' ? COMMIT_EXCEPTION[commit.state] : undefined;
  const name = record && targets.find((t) => t.type === record.type && t.id === record.id)?.name;
  return (
    <>
      {record ? (
        <span className="block text-muted-foreground" dir="auto">
          {name || `${record.type} ${record.id}`}
        </span>
      ) : null}
      {exception ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Badge
                className="mt-1 h-auto max-w-full whitespace-normal rounded-md text-start"
                render={<button type="button" />}
                variant="secondary"
              />
            }
          >
            {exception.label}
          </TooltipTrigger>
          <TooltipContent>{exception.detail}</TooltipContent>
        </Tooltip>
      ) : null}
    </>
  );
}
