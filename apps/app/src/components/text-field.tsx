import { Input } from '@logbird/ui/components/ui/input';
import { Label } from '@logbird/ui/components/ui/label';
import { Textarea } from '@logbird/ui/components/ui/textarea';
import type { ReactNode } from 'react';
import { HelpTip } from '@/components/settings-section';

/** What the label's info button says, for a field's accessible description, and the field's error once it is invalid. */
export function FieldHint({ id, help, error }: { id: string; help?: ReactNode; error?: string }) {
  return (
    <>
      {error ? (
        // Announced when it appears: a keyboard user submitting from elsewhere still hears what to fix.
        <p className="text-destructive text-xs" id={`${id}-error`} role="alert">
          {error}
        </p>
      ) : null}
      {help ? (
        <p className="sr-only" id={`${id}-help`}>
          {help}
        </p>
      ) : null}
    </>
  );
}
/** The ids of a field's error and help, for `aria-describedby`. */
export const describedBy = (id: string, { help, error }: { help?: unknown; error?: string }) =>
  [error ? `${id}-error` : null, help ? `${id}-help` : null].filter(Boolean).join(' ') || undefined;

export const Optional = () => <span className="font-normal text-muted-foreground">(optional)</span>;

/** A labelled text field, with its rules behind the label's info button and its error below. */
export function TextField({
  id,
  label,
  optional,
  help,
  error,
  multiline,
  ...props
}: {
  id: string;
  label: string;
  optional?: boolean;
  help?: ReactNode;
  error: string | undefined;
  multiline?: boolean;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  const common = {
    'aria-describedby': describedBy(id, { help, error }),
    'aria-invalid': Boolean(error) || undefined,
    autoCapitalize: 'off',
    autoComplete: 'off',
    className: 'font-mono',
    id,
    onChange: (e: { target: { value: string } }) => props.onChange(e.target.value),
    placeholder: props.placeholder,
    spellCheck: false,
    value: props.value,
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <Label htmlFor={id}>
          {label}
          {optional ? <Optional /> : null}
        </Label>
        {help ? <HelpTip label={label.toLowerCase()}>{help}</HelpTip> : null}
      </div>
      {multiline ? <Textarea {...common} rows={2} /> : <Input {...common} />}
      <FieldHint error={error} help={help} id={id} />
    </div>
  );
}
