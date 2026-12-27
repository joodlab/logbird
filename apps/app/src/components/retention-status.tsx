import { TriangleAlertIcon } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { Timestamp } from '@/components/timestamp';
import { nextPurgeState } from '@/lib/retention';

/** One fact in the retention status grid: a label, the value, and a detail only when the reader has to know or act. */
export function StatusItem({ label, children, detail }: { label: string; children: ReactNode; detail?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1.5 font-medium text-sm">{children}</dd>
      {detail ? <dd className="text-muted-foreground text-xs">{detail}</dd> : null}
    </div>
  );
}

/**
 * The next retention run, never as a past time: past its time it is running now or overdue, and overdue means the
 * retention worker is delayed or stopped (#318). A retention pause stops deletion whatever the schedule says.
 */
export function NextPurge({ at, running, paused = false }: { at: string | null; running: boolean; paused?: boolean }) {
  // Time moves on even when the status does not change: look again every 15 s.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  const label = 'Next deletion';
  if (paused) return <StatusItem label={label}>Paused</StatusItem>;
  const state = nextPurgeState(at, now, running);
  if (state === 'running' || (state === 'none' && running)) return <StatusItem label={label}>Running now</StatusItem>;
  if (state === 'none')
    return (
      <StatusItem label={label}>
        <span className="font-normal text-muted-foreground">Not scheduled</span>
      </StatusItem>
    );
  if (state === 'scheduled')
    return (
      <StatusItem label={label}>
        <Timestamp format="relative" iso={at} />
      </StatusItem>
    );
  return (
    <StatusItem
      detail={
        <span data-testid="purge-overdue">
          Due <Timestamp format="relative" iso={at} />. Ask whoever runs Logbird to check the retention worker.
        </span>
      }
      label={label}
    >
      <span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
        <TriangleAlertIcon aria-hidden className="size-3.5" />
        Overdue
      </span>
    </StatusItem>
  );
}
