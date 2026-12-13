import { Radio as RadioPrimitive, RadioGroup as RadioGroupPrimitive, RadioIndicator } from '@ui-sdk/react/radio';
import type * as React from 'react';
import { cn } from '../../lib/utils';
import { filterChipClassName } from '../filter-chip';

type RadioGroupPrimitiveProps = React.ComponentProps<typeof RadioGroupPrimitive>;
type RadioValueChangeDetails = Parameters<NonNullable<RadioGroupPrimitiveProps['onValueChange']>>[1];
type RadioPrimitiveProps = React.ComponentProps<typeof RadioPrimitive>;

/**
 * UI SDK radio values are strings. Numeric values (retention days) are accepted and stringified, as Base UI allowed
 * any value; `onValueChange` reports the string and skips the SDK's `null` (a form reset), which consumers never
 * handled.
 */
type RadioGroupProps = Omit<RadioGroupPrimitiveProps, 'value' | 'defaultValue' | 'onValueChange'> & {
  value?: string | number | null;
  defaultValue?: string | number | null;
  onValueChange?: (value: string, details: RadioValueChangeDetails) => void;
};

const toRadioValue = (value: string | number | null | undefined) => (value === null || value === undefined ? value : String(value));

function RadioGroup({ className, value, defaultValue, onValueChange, ...props }: RadioGroupProps) {
  return (
    <RadioGroupPrimitive
      className={cn('grid w-full gap-2', className)}
      data-slot="radio-group"
      defaultValue={toRadioValue(defaultValue)}
      onValueChange={(next, details) => {
        if (next !== null) onValueChange?.(next, details);
      }}
      value={toRadioValue(value)}
      {...props}
    />
  );
}

type RadioItemProps = Omit<RadioPrimitiveProps, 'value'> & { value: string | number };

function RadioGroupItem({ className, value, ...props }: RadioItemProps) {
  return (
    <RadioPrimitive
      className={cn(
        'group/radio-group-item peer relative flex aspect-square size-4 shrink-0 rounded-full border border-input outline-none group-has-[:focus-visible]/field-label:ring-0 group-has-[:focus-visible]/field-label:not-data-checked:border-input after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-disabled:cursor-not-allowed data-disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 aria-invalid:aria-checked:border-primary dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground group-has-[:focus-visible]/field-label:data-checked:border-primary dark:data-checked:bg-primary',
        className,
      )}
      data-slot="radio-group-item"
      value={String(value)}
      {...props}
    >
      <RadioIndicator className="flex size-4 items-center justify-center" data-slot="radio-group-indicator">
        <span className="absolute top-1/2 start-1/2 size-2 -translate-x-1/2 rtl:translate-x-1/2 -translate-y-1/2 rounded-full bg-primary-foreground" />
      </RadioIndicator>
    </RadioPrimitive>
  );
}

const radioCardClassName =
  'flex cursor-pointer flex-col items-start gap-0.5 rounded-lg border bg-card p-3 text-start outline-none transition-colors hover:border-foreground/25 focus-visible:outline-hidden focus-visible:ring-3 focus-visible:ring-ring/50 data-checked:border-brand data-checked:ring-1 data-checked:ring-brand data-disabled:cursor-not-allowed data-disabled:opacity-60 data-disabled:hover:border-border data-checked:data-disabled:hover:border-brand forced-colors:data-checked:border-[Highlight]';

/**
 * A whole card or chip as one radio of a `RadioGroup`: one Tab stop per group, arrow keys move the selection
 * (UI SDK roving focus). Use instead of `button role="radio"`. The chip looks exactly like `FilterChip`.
 */
function RadioChoice({ className, value, variant = 'card', ...props }: RadioItemProps & { variant?: 'card' | 'chip' }) {
  return (
    <RadioPrimitive
      className={(state) =>
        cn(
          variant === 'chip'
            ? cn(filterChipClassName(state.checked), 'data-disabled:pointer-events-none data-disabled:opacity-50')
            : radioCardClassName,
          typeof className === 'function' ? className(state) : className,
        )
      }
      data-slot="radio-choice"
      value={String(value)}
      {...props}
    />
  );
}

export { RadioChoice, RadioGroup, RadioGroupItem };
