import { RETENTION_OPTIONS } from '@logbird/contracts';
import { RadioChoice, RadioGroup } from '@logbird/ui/components/ui/radio-group';
import { cn } from '@logbird/ui/lib/utils';
import { useId } from 'react';
import { formatRetention } from '@/lib/format';

const COMMON = [
  { days: 30, hint: 'Debugging' },
  { days: 90, hint: 'Recommended' },
  { days: 365, hint: 'Compliance' },
] as const;

/**
 * Retention chooser: every supported window as ONE radio group (one Tab stop, arrow keys move the selection), with
 * three common windows repeated above as large cards. The cards are pointer shortcuts that set the same value, hidden
 * from assistive tech and out of the Tab order so the value is never announced twice. On a phone they are left out:
 * there the same choice would show twice, and the chips already fit.
 */
export function RetentionPicker({
  value,
  onChange,
  current,
  disabled = false,
  'aria-label': ariaLabel = 'Retention',
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
}: {
  value: number;
  onChange: (days: number) => void;
  current?: number;
  /** Read-only (members): shows the current window without letting it change. */
  disabled?: boolean;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div aria-hidden className="grid grid-cols-3 gap-2 max-sm:hidden" data-testid="retention-shortcuts">
        {COMMON.map(({ days, hint }) => (
          <button
            className={cn(
              'flex flex-col items-start gap-0.5 rounded-lg border bg-card p-3 text-start outline-none transition-colors hover:border-foreground/25 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:border-border',
              value === days && 'border-brand ring-1 ring-brand disabled:hover:border-brand forced-colors:border-[Highlight]',
            )}
            data-active={value === days || undefined}
            disabled={disabled}
            key={days}
            onClick={() => onChange(days)}
            // A pointer shortcut: clicking must not move focus onto an element hidden from assistive tech.
            onMouseDown={(event) => event.preventDefault()}
            tabIndex={-1}
            type="button"
          >
            <span className="font-medium text-sm">{formatRetention(days)}</span>
            <span className="text-muted-foreground text-xs">{hint}</span>
          </button>
        ))}
      </div>
      <RadioGroup
        aria-describedby={ariaDescribedBy}
        aria-label={ariaLabelledBy ? undefined : ariaLabel}
        aria-labelledby={ariaLabelledBy}
        className="flex flex-wrap gap-1.5"
        disabled={disabled}
        onValueChange={(days) => onChange(Number(days))}
        value={value}
      >
        {RETENTION_OPTIONS.map((days) => {
          const hint = COMMON.find((c) => c.days === days)?.hint;
          return (
            <RadioChoice className="tabular-nums" key={days} value={days} variant="chip">
              {formatRetention(days)}
              {hint ? (
                // Read out at every size; shown on a phone, where the cards that show it on larger screens are left out.
                <span className="font-normal text-muted-foreground text-xs sm:sr-only">
                  <span className="sr-only">, </span>
                  {hint.toLowerCase()}
                </span>
              ) : null}
              {current === days ? (
                <span className="font-normal text-xs">
                  <span className="sr-only">, </span>current
                </span>
              ) : null}
            </RadioChoice>
          );
        })}
      </RadioGroup>
    </div>
  );
}

/** The first-project wizard and the in-app dialog explain the same deletion policy. */
export const ProjectRetentionField = ({ value, onChange }: { value: number; onChange: (days: number) => void }) => {
  const label = useId();
  const help = useId();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        <span className="font-medium text-sm" id={label}>
          Retention
        </span>
        <p className="text-muted-foreground text-xs" id={help}>
          Events older than {formatRetention(value)} are permanently deleted. You can change this later in Settings.
        </p>
      </div>
      <RetentionPicker aria-describedby={help} aria-labelledby={label} onChange={onChange} value={value} />
    </div>
  );
};
