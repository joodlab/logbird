import { cn } from '@logbird/ui/lib/utils';
import { Link } from '@tanstack/react-router';
import { ChevronRightIcon } from 'lucide-react';
import type { DeliveryProblem } from '@/lib/api/capture-health';
import { useCan } from '@/lib/permissions';

/** Applications whose events may be missing and alert channels that cannot send. Webhook rows open the webhook settings. */
export function DeliveryProblems({ projectId, problems }: { projectId: string; problems: DeliveryProblem[] }) {
  const { isAdmin } = useCan();
  return (
    <ul className="divide-y" data-testid="delivery-problems">
      {problems.map((problem) => {
        const body = (
          <>
            <span className={cn('truncate font-medium text-sm sm:w-56 sm:shrink-0', problem.kind === 'source' && 'font-mono text-[13px]')}>
              {problem.name}
            </span>
            <span
              className={cn('min-w-0 flex-1 text-sm', problem.severity === 'critical' ? 'text-outcome-failure-foreground' : 'text-muted-foreground')}
            >
              {problem.detail}
            </span>
          </>
        );
        const className = 'relative flex flex-col gap-0.5 px-4 py-2.5 sm:flex-row sm:items-center sm:gap-4';
        return (
          <li key={problem.key}>
            {problem.kind === 'webhook' && isAdmin ? (
              <Link
                className={cn(className, 'pe-10 outline-none transition-colors hover:bg-muted/50 focus-visible:bg-muted/50')}
                params={{ projectId }}
                to="/p/$projectId/settings/webhooks"
              >
                {body}
                <ChevronRightIcon aria-hidden className="absolute end-4 size-4 text-muted-foreground max-sm:top-3 rtl:rotate-180" />
              </Link>
            ) : (
              <div className={className}>{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
