import { CASE_LIMITS, CASE_OUTCOMES, type CaseDetail, OUTCOMES_NEEDING_EVIDENCE, recordRefSchema, ticketRefSchema } from '@logbird/contracts';
import { Button } from '@logbird/ui/components/ui/button';
import { Checkbox } from '@logbird/ui/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@logbird/ui/components/ui/dialog';
import { NativeSelect, NativeSelectOption } from '@logbird/ui/components/ui/native-select';
import { RadioGroup, RadioGroupItem } from '@logbird/ui/components/ui/radio-group';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { Textarea } from '@logbird/ui/components/ui/textarea';
import { useQuery } from '@tanstack/react-query';
import { XIcon } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { toast } from 'sonner';
import { ActionName } from '@/components/action-name';
import { Timestamp } from '@/components/timestamp';
import { type CaseChangeInput, internalSummaryQuery, useCaseChange } from '@/lib/api/cases';
import { personLabel } from '@/lib/events';
import { useOrganization } from '@/lib/organization';
import { OUTCOME_LABELS } from './case-copy';
import { changeProblem } from './case-evidence';
import { Field, TextInput } from './parts';

interface DialogProps {
  projectId: string;
  detail: CaseDetail;
  open: boolean;
  onClose: () => void;
}

/** A dialog whose form starts from the case as it is each time it opens. */
function CaseDialog({ title, open, onClose, children }: { title: string; open: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <Dialog onOpenChange={(next) => (next ? undefined : onClose())} open={open}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {open ? children : null}
      </DialogContent>
    </Dialog>
  );
}

/** Sends the changes, closes on success, and keeps the server's refusal next to the button that caused it. */
function useSave({ projectId, detail, onClose }: DialogProps, done: string) {
  const change = useCaseChange(projectId, detail);
  const save = (changes: readonly CaseChangeInput[]) => {
    if (!changes.length) return onClose();
    change.mutate(changes, {
      onSuccess: () => {
        toast.success(done);
        onClose();
      },
    });
  };
  return { save, saving: change.isPending, problem: change.error ? changeProblem(change.error) : null };
}

function Actions({ label, saving, problem, onClose }: { label: string; saving: boolean; problem: string | null; onClose: () => void }) {
  return (
    <>
      {problem ? (
        <p className="text-destructive text-sm" role="alert">
          {problem}
        </p>
      ) : null}
      <DialogFooter>
        <Button onClick={onClose} type="button" variant="outline">
          Cancel
        </Button>
        <Button loading={saving} type="submit">
          {label}
        </Button>
      </DialogFooter>
    </>
  );
}

export function EditCaseDialog(props: DialogProps) {
  return (
    <CaseDialog onClose={props.onClose} open={props.open} title="Edit case">
      <EditForm {...props} />
    </CaseDialog>
  );
}

function EditForm(props: DialogProps) {
  const { detail, onClose } = props;
  const ids = useId();
  const [title, setTitle] = useState(detail.title);
  const [ticketRef, setTicketRef] = useState(detail.ticketRef ?? '');
  const [recordType, setRecordType] = useState(detail.record?.type ?? '');
  const [recordId, setRecordId] = useState(detail.record?.id ?? '');
  const [errors, setErrors] = useState<{ title?: string; ticketRef?: string; record?: string }>({});
  const { save, saving, problem } = useSave(props, 'Case saved');
  const submit = (submitted: FormEvent) => {
    submitted.preventDefault();
    const ticket = ticketRef.trim();
    const hasRecord = Boolean(recordType.trim() || recordId.trim());
    const record = recordRefSchema.safeParse({ type: recordType, id: recordId });
    const next = {
      title: title.trim() ? undefined : 'Enter a title.',
      ticketRef: ticket && !ticketRefSchema.safeParse(ticket).success ? 'Use only letters, digits and . _ # -' : undefined,
      record: hasRecord && !record.success ? 'Enter both the record type and the record ID, or neither.' : undefined,
    };
    setErrors(next);
    if (next.title || next.ticketRef || next.record) return;
    const nextRecord = hasRecord && record.success ? record.data : null;
    const recordChanged = nextRecord?.type !== detail.record?.type || nextRecord?.id !== detail.record?.id;
    const update: CaseChangeInput = {
      kind: 'update',
      ...(title.trim() === detail.title ? {} : { title: title.trim() }),
      ...(ticket === (detail.ticketRef ?? '') ? {} : { ticketRef: ticket || null }),
      ...(recordChanged ? { record: nextRecord } : {}),
    };
    save(Object.keys(update).length > 1 ? [update] : []);
  };
  return (
    <form className="flex flex-col gap-4" noValidate onSubmit={submit}>
      <TextInput error={errors.title} id={`${ids}-title`} label="Title" maxLength={CASE_LIMITS.title} onChange={setTitle} value={title} />
      <TextInput error={errors.ticketRef} id={`${ids}-ticket`} label="Ticket reference" mono onChange={setTicketRef} value={ticketRef} />
      {/* What a resolution rests on stays as it was resolved: the server refuses a record change on a resolved case. */}
      {detail.status === 'open' ? (
        <div className="flex flex-col gap-1.5">
          <div className="grid gap-3 sm:grid-cols-2">
            <TextInput id={`${ids}-record-type`} label="Record type" mono onChange={setRecordType} value={recordType} />
            <TextInput id={`${ids}-record-id`} label="Record ID" mono onChange={setRecordId} value={recordId} />
          </div>
          {errors.record ? (
            <p className="text-destructive text-xs" role="alert">
              {errors.record}
            </p>
          ) : null}
        </div>
      ) : null}
      <Actions label="Save case" onClose={onClose} problem={problem} saving={saving} />
    </form>
  );
}

export function ShareCaseDialog(props: DialogProps) {
  return (
    <CaseDialog onClose={props.onClose} open={props.open} title="Assign and share">
      <ShareForm {...props} />
    </CaseDialog>
  );
}

const NOBODY = '';

function ShareForm(props: DialogProps) {
  const { detail, onClose } = props;
  const ids = useId();
  const { org } = useOrganization();
  const [assignee, setAssignee] = useState(detail.assignee?.memberId ?? NOBODY);
  const [visibility, setVisibility] = useState(detail.visibility);
  const [grants, setGrants] = useState(detail.grants);
  const { save, saving, problem } = useSave(props, 'Access saved');
  // Someone named on the case who has since left is still listed by the name the case holds.
  const members = org.data?.members.map((member) => ({ memberId: member.id, name: personLabel(member.user) })) ?? [];
  const known = [...members, ...(detail.assignee && !members.some((m) => m.memberId === detail.assignee?.memberId) ? [detail.assignee] : [])];
  const addable = members.filter((member) => !grants.some((grant) => grant.memberId === member.memberId));
  const submit = (submitted: FormEvent) => {
    submitted.preventDefault();
    const update: CaseChangeInput = {
      kind: 'update',
      ...(assignee === (detail.assignee?.memberId ?? NOBODY) ? {} : { assigneeMemberId: assignee || null }),
      ...(visibility === detail.visibility ? {} : { visibility }),
    };
    const sent = grants.map(({ memberId, access }) => ({ memberId, access }));
    const before = detail.grants.map(({ memberId, access }) => ({ memberId, access }));
    save([
      ...(Object.keys(update).length > 1 ? [update] : []),
      ...(JSON.stringify(sent) === JSON.stringify(before) ? [] : [{ kind: 'share', grants: sent } as const]),
    ]);
  };
  if (org.isPending) return <Skeleton className="h-48 w-full" />;
  return (
    <form className="flex flex-col gap-5" noValidate onSubmit={submit}>
      <Field id={`${ids}-assignee`} label="Assigned to">
        <NativeSelect className="w-full" id={`${ids}-assignee`} onChange={(change) => setAssignee(change.target.value)} value={assignee}>
          <NativeSelectOption value={NOBODY}>Nobody</NativeSelectOption>
          {known.map((member) => (
            <NativeSelectOption key={member.memberId} value={member.memberId}>
              {member.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 font-medium text-sm">Who can open this case</legend>
        <RadioGroup onValueChange={(value) => setVisibility(value as CaseDetail['visibility'])} value={visibility}>
          {/* oxlint-disable-next-line jsx-a11y/label-has-associated-control -- the UI SDK radio inside is the control */}
          <label className="flex items-center gap-2 text-sm">
            <RadioGroupItem value="restricted" />
            Owners, admins, the assignee and the people below
          </label>
          {/* oxlint-disable-next-line jsx-a11y/label-has-associated-control -- the UI SDK radio inside is the control */}
          <label className="flex items-center gap-2 text-sm">
            <RadioGroupItem value="project" />
            Everyone in the workspace
          </label>
        </RadioGroup>
      </fieldset>
      <div className="flex flex-col gap-2">
        {grants.length ? (
          <ul className="flex flex-col gap-2" data-testid="case-grants">
            {grants.map((grant) => (
              <li className="flex items-center gap-2" key={grant.memberId}>
                <span className="min-w-0 flex-1 truncate text-sm">{grant.name}</span>
                <NativeSelect
                  aria-label={`Access of ${grant.name}`}
                  onChange={(change) =>
                    setGrants(grants.map((entry) => (entry === grant ? { ...grant, access: change.target.value as typeof grant.access } : entry)))
                  }
                  size="sm"
                  value={grant.access}
                >
                  <NativeSelectOption value="view">Can view</NativeSelectOption>
                  <NativeSelectOption value="edit">Can edit</NativeSelectOption>
                </NativeSelect>
                <Button
                  aria-label={`Remove ${grant.name}`}
                  onClick={() => setGrants(grants.filter((entry) => entry !== grant))}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                >
                  <XIcon />
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {addable.length && grants.length < CASE_LIMITS.grants ? (
          <Field id={`${ids}-add`} label="Share with">
            <NativeSelect
              className="w-full"
              id={`${ids}-add`}
              onChange={(change) => {
                const member = addable.find((entry) => entry.memberId === change.target.value);
                if (member) setGrants([...grants, { ...member, access: 'view' }]);
              }}
              value={NOBODY}
            >
              <NativeSelectOption value={NOBODY}>Choose a person</NativeSelectOption>
              {addable.map((member) => (
                <NativeSelectOption key={member.memberId} value={member.memberId}>
                  {member.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        ) : null}
      </div>
      <Actions label="Save access" onClose={onClose} problem={problem} saving={saving} />
    </form>
  );
}

export function ResolveCaseDialog(props: DialogProps) {
  return (
    <CaseDialog onClose={props.onClose} open={props.open} title="Resolve case">
      <ResolveForm {...props} />
    </CaseDialog>
  );
}

function ResolveForm(props: DialogProps) {
  const { projectId, detail, onClose } = props;
  const ids = useId();
  // Read now: a resolution can only name events that can still be read.
  const summary = useQuery(internalSummaryQuery(projectId, detail.id));
  const [outcome, setOutcome] = useState<(typeof CASE_OUTCOMES)[number]>('cause_confirmed');
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { save, saving, problem } = useSave(props, 'Case resolved');
  const facts = summary.data?.facts ?? [];
  const needsEvidence = OUTCOMES_NEEDING_EVIDENCE.includes(outcome);
  const submit = (submitted: FormEvent) => {
    submitted.preventDefault();
    if (needsEvidence && !chosen.length)
      return setError(facts.length ? 'Choose the events that show this.' : 'This outcome needs an event that shows it. Add evidence first.');
    setError(null);
    save([{ kind: 'resolve', outcome, evidenceIds: [...chosen], ...(note.trim() ? { note: note.trim() } : {}) }]);
  };
  return (
    <form className="flex flex-col gap-5" noValidate onSubmit={submit}>
      <fieldset>
        <legend className="mb-2 font-medium text-sm">Outcome</legend>
        <RadioGroup
          onValueChange={(value) => {
            setOutcome(value as typeof outcome);
            setError(null);
          }}
          value={outcome}
        >
          {CASE_OUTCOMES.map((value) => (
            // the radio inside is the control
            <label className="flex items-center gap-2 text-sm" key={value}>
              <RadioGroupItem value={value} />
              {OUTCOME_LABELS[value]}
            </label>
          ))}
        </RadioGroup>
      </fieldset>
      <fieldset aria-describedby={error ? `${ids}-error` : undefined} className="flex flex-col gap-2">
        <legend className="mb-2 font-medium text-sm">{needsEvidence ? 'Events that show it' : 'Events that show it (optional)'}</legend>
        {summary.isPending ? (
          <Skeleton className="h-10 w-full" />
        ) : summary.isError ? (
          <p className="text-destructive text-sm" role="alert">
            {changeProblem(summary.error)}
          </p>
        ) : facts.length === 0 ? (
          <p className="text-muted-foreground text-sm">No event of this case can be read.</p>
        ) : (
          facts.map((fact) => (
            // oxlint-disable-next-line jsx-a11y/label-has-associated-control -- the UI SDK checkbox inside is the control
            <label className="flex min-w-0 items-center gap-2 text-sm" key={fact.eventId}>
              <Checkbox
                checked={chosen.includes(fact.eventId)}
                onCheckedChange={(checked) => setChosen(checked ? [...chosen, fact.eventId] : chosen.filter((id) => id !== fact.eventId))}
              />
              <ActionName action={fact.action} />
              <Timestamp className="shrink-0 text-muted-foreground text-xs" iso={fact.at} />
            </label>
          ))
        )}
        {error ? (
          <p className="text-destructive text-xs" id={`${ids}-error`} role="alert">
            {error}
          </p>
        ) : null}
      </fieldset>
      <Field id={`${ids}-note`} label="Note (optional)">
        <Textarea id={`${ids}-note`} maxLength={CASE_LIMITS.note} onChange={(change) => setNote(change.target.value)} value={note} />
      </Field>
      <Actions label="Resolve case" onClose={onClose} problem={problem} saving={saving} />
    </form>
  );
}

export function ReopenCaseDialog(props: DialogProps) {
  return (
    <CaseDialog onClose={props.onClose} open={props.open} title="Reopen case">
      <ReopenForm {...props} />
    </CaseDialog>
  );
}

function ReopenForm(props: DialogProps) {
  const ids = useId();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | undefined>();
  const { save, saving, problem } = useSave(props, 'Case reopened');
  const submit = (submitted: FormEvent) => {
    submitted.preventDefault();
    if (!note.trim()) return setError('Say why the case is open again.');
    save([{ kind: 'reopen', note: note.trim() }]);
  };
  return (
    <form className="flex flex-col gap-4" noValidate onSubmit={submit}>
      <Field error={error} id={`${ids}-note`} label="Reason">
        <Textarea
          aria-describedby={error ? `${ids}-note-error` : undefined}
          aria-invalid={Boolean(error) || undefined}
          id={`${ids}-note`}
          maxLength={CASE_LIMITS.note}
          onChange={(change) => setNote(change.target.value)}
          value={note}
        />
      </Field>
      <Actions label="Reopen case" onClose={props.onClose} problem={problem} saving={saving} />
    </form>
  );
}
