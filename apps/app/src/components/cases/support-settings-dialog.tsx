import { type CustomerPolicy, customerPolicySchema, type SupportSettings, ticketUrlTemplateSchema } from '@logbird/contracts';
import { ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@logbird/ui/components/ui/dialog';
import { Input } from '@logbird/ui/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@logbird/ui/components/ui/native-select';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { useQuery } from '@tanstack/react-query';
import { PlusIcon, XIcon } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { toast } from 'sonner';
import { supportSettingsQuery, useUpdateSupportSettings } from '@/lib/api/cases';
import { errorMessage } from '@/lib/api/errors';
import { TextInput } from './parts';

/** The form's rows. `key` only keeps a row's inputs in place while rows above it are removed. */
let lastKey = 0;
const nextKey = () => ++lastKey;

interface ValueRow {
  key: number;
  value: string;
  label: string;
}
interface FieldRow {
  key: number;
  field: string;
  label: string;
  show: 'number' | 'values';
  values: ValueRow[];
}
interface ActionRow {
  key: number;
  action: string;
  label: string;
  fields: FieldRow[];
}

export function toRows(policy: CustomerPolicy): ActionRow[] {
  return policy.actions.map((entry) => ({
    key: nextKey(),
    action: entry.action,
    label: entry.label,
    fields: entry.fields.map((field) => ({
      key: nextKey(),
      field: field.field,
      label: field.label,
      show: field.show === 'number' ? 'number' : 'values',
      values: field.show === 'number' ? [] : Object.entries(field.show).map(([value, label]) => ({ key: nextKey(), value, label })),
    })),
  }));
}

/** The policy the rows describe, or null when a row is incomplete or an action is named twice. */
export function toPolicy(rows: readonly ActionRow[]): CustomerPolicy | null {
  const parsed = customerPolicySchema.safeParse({
    actions: rows.map((row) => ({
      action: row.action,
      label: row.label,
      fields: row.fields.map((field) => ({
        field: field.field,
        label: field.label,
        show: field.show === 'number' ? 'number' : Object.fromEntries(field.values.map((entry) => [entry.value, entry.label])),
      })),
    })),
  });
  const complete = rows.every((row) =>
    row.fields.every((field) => field.show === 'number' || new Set(field.values.map((v) => v.value)).size === field.values.length),
  );
  return parsed.success && complete ? parsed.data : null;
}

/**
 * Project settings for cases, for owners and admins: where a ticket reference links to, and the wording a customer
 * summary may use. An action that is not listed is never described to a customer; a value shows only as a plain number
 * or in the words written here, so text from an event never reaches one.
 */
export function SupportSettingsDialog({ projectId, open, onClose }: { projectId: string; open: boolean; onClose: () => void }) {
  const settings = useQuery({ ...supportSettingsQuery(projectId), enabled: open });
  return (
    <Dialog onOpenChange={(next) => (next ? undefined : onClose())} open={open}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Case settings</DialogTitle>
        </DialogHeader>
        {!open ? null : settings.isPending ? (
          <Skeleton className="h-48 w-full" />
        ) : settings.isError ? (
          <ErrorState error={settings.error} onRetry={() => settings.refetch()} size="sm" />
        ) : (
          <SettingsForm onClose={onClose} projectId={projectId} settings={settings.data} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SettingsForm({ projectId, settings, onClose }: { projectId: string; settings: SupportSettings; onClose: () => void }) {
  const ids = useId();
  const [template, setTemplate] = useState(settings.ticketUrlTemplate ?? '');
  const [rows, setRows] = useState(() => toRows(settings.customerPolicy));
  const [errors, setErrors] = useState<{ template?: string; wording?: string }>({});
  const update = useUpdateSupportSettings(projectId);
  const patch = (key: number, change: Partial<ActionRow>) => setRows(rows.map((row) => (row.key === key ? { ...row, ...change } : row)));
  const patchField = (row: ActionRow, key: number, change: Partial<FieldRow>) =>
    patch(row.key, { fields: row.fields.map((field) => (field.key === key ? { ...field, ...change } : field)) });

  const submit = (submitted: FormEvent) => {
    submitted.preventDefault();
    const link = template.trim();
    const policy = toPolicy(rows);
    const next = {
      template: link && !ticketUrlTemplateSchema.safeParse(link).success ? 'Use an https address with {ticket} once, after the host.' : undefined,
      wording: policy ? undefined : 'Fill in every row, and name each action and each value once.',
    };
    setErrors(next);
    if (!policy || next.template) return;
    update.mutate(
      { ticketUrlTemplate: link || null, customerPolicy: policy },
      {
        onSuccess: () => {
          toast.success('Case settings saved');
          onClose();
        },
      },
    );
  };

  return (
    <form className="flex flex-col gap-6" noValidate onSubmit={submit}>
      <TextInput
        error={errors.template}
        id={`${ids}-template`}
        label="Ticket link"
        mono
        onChange={setTemplate}
        placeholder="https://support.example.com/tickets/{ticket}"
        value={template}
      />
      <section className="flex flex-col gap-3">
        <h3 className="font-medium text-sm">Customer wording</h3>
        {rows.map((row) => (
          <div className="flex flex-col gap-3 rounded-lg border p-3" data-testid="wording-action" key={row.key}>
            <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-end gap-2">
              <TextInput id={`${ids}-action-${row.key}`} label="Action" mono onChange={(action) => patch(row.key, { action })} value={row.action} />
              <TextInput
                id={`${ids}-label-${row.key}`}
                label="What the customer reads"
                onChange={(label) => patch(row.key, { label })}
                value={row.label}
              />
              <Button
                aria-label={`Remove ${row.action || 'this action'}`}
                onClick={() => setRows(rows.filter((entry) => entry.key !== row.key))}
                size="icon"
                type="button"
                variant="ghost"
              >
                <XIcon />
              </Button>
            </div>
            {row.fields.map((field) => (
              <div className="flex flex-col gap-2 ps-4" key={field.key}>
                <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto] items-center gap-2">
                  <Input
                    aria-label="Field"
                    className="font-mono"
                    onChange={(change) => patchField(row, field.key, { field: change.target.value })}
                    placeholder="Field"
                    value={field.field}
                  />
                  <Input
                    aria-label="What the customer reads for this field"
                    onChange={(change) => patchField(row, field.key, { label: change.target.value })}
                    placeholder="What the customer reads"
                    value={field.label}
                  />
                  <NativeSelect
                    aria-label="Values shown"
                    onChange={(change) => patchField(row, field.key, { show: change.target.value as FieldRow['show'] })}
                    value={field.show}
                  >
                    <NativeSelectOption value="number">Numbers as stored</NativeSelectOption>
                    <NativeSelectOption value="values">Only listed values</NativeSelectOption>
                  </NativeSelect>
                  <Button
                    aria-label={`Remove field ${field.field || ''}`}
                    onClick={() => patch(row.key, { fields: row.fields.filter((entry) => entry.key !== field.key) })}
                    size="icon"
                    type="button"
                    variant="ghost"
                  >
                    <XIcon />
                  </Button>
                </div>
                {field.show === 'values' ? (
                  <div className="flex flex-col gap-2 ps-4">
                    {field.values.map((entry) => (
                      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2" key={entry.key}>
                        <Input
                          aria-label="Stored value"
                          className="font-mono"
                          onChange={(change) =>
                            patchField(row, field.key, {
                              values: field.values.map((v) => (v.key === entry.key ? { ...v, value: change.target.value } : v)),
                            })
                          }
                          placeholder="Stored value"
                          value={entry.value}
                        />
                        <Input
                          aria-label="What the customer reads for this value"
                          onChange={(change) =>
                            patchField(row, field.key, {
                              values: field.values.map((v) => (v.key === entry.key ? { ...v, label: change.target.value } : v)),
                            })
                          }
                          placeholder="What the customer reads"
                          value={entry.label}
                        />
                        <Button
                          aria-label={`Remove value ${entry.value}`}
                          onClick={() => patchField(row, field.key, { values: field.values.filter((v) => v.key !== entry.key) })}
                          size="icon"
                          type="button"
                          variant="ghost"
                        >
                          <XIcon />
                        </Button>
                      </div>
                    ))}
                    <Button
                      className="self-start"
                      onClick={() => patchField(row, field.key, { values: [...field.values, { key: nextKey(), value: '', label: '' }] })}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      <PlusIcon />
                      Add value
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
            <Button
              className="self-start"
              onClick={() => patch(row.key, { fields: [...row.fields, { key: nextKey(), field: '', label: '', show: 'number', values: [] }] })}
              size="sm"
              type="button"
              variant="ghost"
            >
              <PlusIcon />
              Add field
            </Button>
          </div>
        ))}
        <Button
          className="self-start"
          onClick={() => setRows([...rows, { key: nextKey(), action: '', label: '', fields: [] }])}
          size="sm"
          type="button"
          variant="outline"
        >
          <PlusIcon />
          Add action
        </Button>
        {errors.wording ? (
          <p className="text-destructive text-xs" role="alert">
            {errors.wording}
          </p>
        ) : null}
      </section>
      {update.isError ? (
        <p className="text-destructive text-sm" role="alert">
          {errorMessage(update.error)}
        </p>
      ) : null}
      <DialogFooter>
        <Button onClick={onClose} type="button" variant="outline">
          Cancel
        </Button>
        <Button loading={update.isPending} type="submit">
          Save settings
        </Button>
      </DialogFooter>
    </form>
  );
}
