import type { SetupStep } from '@logbird/contracts';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@logbird/ui/components/ui/collapsible';
import { cn } from '@logbird/ui/lib/utils';
import { ChevronDownIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { Timestamp } from '@/components/timestamp';
import type { StepCopy } from './steps';
import { STATUS_LABEL, StepStatusIcon, stepAnchor } from './steps';

export const StepSection = ({ step, copy, linked, children }: { step: SetupStep; copy: StepCopy; linked: boolean; children: ReactNode }) => {
  // Polls update the status without folding an open panel or interrupting work inside it.
  const [open, setOpen] = useState(step.status !== 'done' || linked);
  return (
    <Collapsible
      className={cn(
        'scroll-mt-20 rounded-xl border bg-card shadow-xs',
        step.status === 'attention' && 'border-outcome-denied/30',
        linked && 'ring-2 ring-brand/30',
      )}
      data-status={step.status}
      data-testid={`step-${step.id}`}
      id={stepAnchor(step.id)}
      onOpenChange={setOpen}
      open={open}
    >
      <CollapsibleTrigger className="group flex w-full items-start gap-3 p-4 text-start sm:p-5">
        <span aria-hidden className="mt-0.5">
          <StepStatusIcon status={step.status} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="font-semibold text-[15px]">{copy.title}</span>
            <span
              className={cn(
                'text-xs',
                step.status === 'done' && 'text-outcome-success-foreground',
                step.status === 'attention' && 'text-outcome-denied-foreground',
                step.status === 'todo' && 'text-muted-foreground',
              )}
            >
              {STATUS_LABEL[step.status]}
              {step.status === 'done' && step.completedAt ? (
                <>
                  {' '}
                  · <Timestamp format="date" iso={step.completedAt} />
                </>
              ) : null}
            </span>
          </span>
          <span className="text-muted-foreground text-sm">{copy.detail}</span>
        </span>
        <ChevronDownIcon className="mt-1 size-4 shrink-0 text-muted-foreground transition-transform group-data-[open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col gap-4 border-t px-4 py-4 sm:px-5">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
};
