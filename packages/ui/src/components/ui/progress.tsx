'use client';

import {
  ProgressIndicator as ProgressIndicatorPrimitive,
  ProgressLabel as ProgressLabelPrimitive,
  Progress as ProgressPrimitive,
  ProgressTrack as ProgressTrackPrimitive,
  ProgressValue as ProgressValuePrimitive,
} from '@ui-sdk/react/progress';
import type * as React from 'react';

import { cn } from '../../lib/utils';

function Progress({
  className,
  children,
  value,
  ...props
}: Omit<React.ComponentProps<typeof ProgressPrimitive>, 'children'> & { children?: React.ReactNode }) {
  return (
    <ProgressPrimitive value={value} data-slot="progress" className={cn('flex flex-wrap gap-3', className)} {...props}>
      {children}
      <ProgressTrack>
        <ProgressIndicator />
      </ProgressTrack>
    </ProgressPrimitive>
  );
}

function ProgressTrack({ className, ...props }: React.ComponentProps<typeof ProgressTrackPrimitive>) {
  return (
    <ProgressTrackPrimitive
      className={cn('relative flex h-1.5 w-full items-center overflow-x-hidden rounded-full bg-muted', className)}
      data-slot="progress-track"
      {...props}
    />
  );
}

function ProgressIndicator({ className, ...props }: React.ComponentProps<typeof ProgressIndicatorPrimitive>) {
  return <ProgressIndicatorPrimitive data-slot="progress-indicator" className={cn('h-full bg-primary transition-all', className)} {...props} />;
}

function ProgressLabel({ className, ...props }: React.ComponentProps<typeof ProgressLabelPrimitive>) {
  return <ProgressLabelPrimitive className={cn('text-sm font-medium', className)} data-slot="progress-label" {...props} />;
}

function ProgressValue({ className, ...props }: React.ComponentProps<typeof ProgressValuePrimitive>) {
  return (
    <ProgressValuePrimitive className={cn('ms-auto text-sm text-muted-foreground tabular-nums', className)} data-slot="progress-value" {...props} />
  );
}

export { Progress, ProgressTrack, ProgressIndicator, ProgressLabel, ProgressValue };
