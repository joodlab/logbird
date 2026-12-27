import { Input } from '@logbird/ui/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@logbird/ui/components/ui/native-select';
import { RadioChoice, RadioGroup } from '@logbird/ui/components/ui/radio-group';
import { HelpTip } from '@/components/settings-section';
import { describedBy, FieldHint } from '@/components/text-field';
import type { Form, WindowUnit } from '@/lib/webhooks';

const HELP =
  'Events that arrive later are stored but not sent to this endpoint. From 1 hour to 3,650 days. A change does not affect deliveries already queued.';

/**
 * How late an event may arrive and still be delivered (#152): within a whole number of hours or days of happening, or
 * "No limit". Events that arrive later (an import, a backfill, a producer that was offline) are stored and searchable
 * as usual; only this endpoint skips them.
 */
export function DeliveryWindowField({
  id,
  value,
  error,
  onChange,
}: {
  id: string;
  value: Pick<Form, 'windowLimited' | 'windowAmount' | 'windowUnit'>;
  error: string | undefined;
  onChange: (patch: Partial<Pick<Form, 'windowLimited' | 'windowAmount' | 'windowUnit'>>) => void;
}) {
  const description = describedBy(id, { help: true, error });
  return (
    <fieldset aria-describedby={description} className="flex min-w-0 flex-col gap-1.5">
      <legend className="mb-1.5">
        <span className="flex items-center gap-1.5 font-medium text-sm">
          Delivery window
          <HelpTip label="the delivery window">{HELP}</HelpTip>
        </span>
      </legend>
      <RadioGroup
        aria-label="Delivery window"
        className="flex flex-wrap gap-2"
        onValueChange={(v) => onChange({ windowLimited: v === 'limited' })}
        value={value.windowLimited ? 'limited' : 'none'}
      >
        <RadioChoice value="limited" variant="chip">
          Limit how late events can arrive
        </RadioChoice>
        <RadioChoice value="none" variant="chip">
          No limit
        </RadioChoice>
      </RadioGroup>
      {value.windowLimited ? (
        <div className="flex items-center gap-2">
          <Input
            aria-describedby={description}
            aria-invalid={Boolean(error) || undefined}
            aria-label="Delivery window amount"
            className="w-24 tabular-nums"
            id={`${id}-amount`}
            inputMode="numeric"
            onChange={(e) => onChange({ windowAmount: e.target.value })}
            value={value.windowAmount}
          />
          <NativeSelect
            aria-describedby={description}
            aria-label="Delivery window unit"
            id={`${id}-unit`}
            onChange={(e) => onChange({ windowUnit: e.target.value as WindowUnit })}
            value={value.windowUnit}
          >
            <NativeSelectOption value="hours">hours</NativeSelectOption>
            <NativeSelectOption value="days">days</NativeSelectOption>
          </NativeSelect>
          <span className="text-muted-foreground text-sm">after they happened</span>
        </div>
      ) : null}
      <FieldHint error={error} help={HELP} id={id} />
    </fieldset>
  );
}
