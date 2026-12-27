import { RETENTION_OPTIONS } from '@logbird/contracts';
import { RadioChoice, RadioGroup } from '@logbird/ui/components/ui/radio-group';
import { useId } from 'react';
import { formatRetention } from '@/lib/format';

const RECOMMENDED_DAYS = 90;

/** Every supported retention window as one radio group: one Tab stop, arrow keys move the selection. */
export function RetentionPicker({
  value,
  onChange,
  current,
  min = 0,
  disabled = false,
  'aria-label': ariaLabel = 'Retention',
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
}: {
  value: number;
  onChange: (days: number) => void;
  current?: number;
  /** Shorter windows cannot be chosen (a retention lock or pause is active). */
  min?: number;
  /** Read-only (members): shows the current window without letting it change. */
  disabled?: boolean;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
}) {
  return (
    <RadioGroup
      aria-describedby={ariaDescribedBy}
      aria-label={ariaLabelledBy ? undefined : ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className="flex flex-wrap gap-1.5"
      disabled={disabled}
      onValueChange={(days) => onChange(Number(days))}
      value={value}
    >
      {RETENTION_OPTIONS.map((days) => (
        <RadioChoice className="tabular-nums" disabled={disabled || days < min} key={days} value={days} variant="chip">
          {formatRetention(days)}
          {days === RECOMMENDED_DAYS ? (
            <span className="font-normal text-muted-foreground text-xs">
              <span className="sr-only">, </span>recommended
            </span>
          ) : null}
          {current === days ? (
            <span className="font-normal text-xs">
              <span className="sr-only">, </span>current
            </span>
          ) : null}
        </RadioChoice>
      ))}
    </RadioGroup>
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
          Events older than {formatRetention(value)} are permanently deleted.
        </p>
      </div>
      <RetentionPicker aria-describedby={help} aria-labelledby={label} onChange={onChange} value={value} />
    </div>
  );
};
