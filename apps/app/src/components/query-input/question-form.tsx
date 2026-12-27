import { Button } from '@logbird/ui/components/ui/button';
import { Input } from '@logbird/ui/components/ui/input';
import { Label } from '@logbird/ui/components/ui/label';
import { NativeSelect, NativeSelectOption } from '@logbird/ui/components/ui/native-select';
import { useQuery } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';
import { current } from '@/lib/api/current';
import { facetQuery, suggestQuery } from '@/lib/api/queries';
import {
  buildQuestion,
  EXPLORER_QUESTIONS,
  type ExplorerQuestion,
  type ExplorerQuestionId,
  explorerQuestion,
  missingInputs,
  type QuestionDraft,
  type QuestionInput,
} from '@/lib/query-questions';

const INPUT: Record<QuestionInput, { label: string; missing: string }> = {
  field: { label: 'Field', missing: 'Enter a field.' },
  before: { label: 'From value', missing: '' },
  after: { label: 'To value', missing: '' },
  action: { label: 'Action', missing: 'Enter an action.' },
  person: { label: 'Support agent ID', missing: '' },
  recordType: { label: 'Record type', missing: 'Enter a record type.' },
  recordId: { label: 'Record ID', missing: 'Enter a record ID.' },
};
/** Inputs that share a line with the one after them. */
const PAIRED: readonly QuestionInput[] = ['before', 'after', 'recordType', 'recordId'];

interface Option {
  value: string;
  label?: string;
}

/** The names this project recorded, offered while typing. Any other text is accepted too. */
function useOptions(projectId: string, range: string, inputs: readonly QuestionInput[]): Partial<Record<QuestionInput, Option[]>> {
  const has = (input: QuestionInput) => inputs.includes(input);
  const fields = useQuery({ ...facetQuery(projectId, 'changes.field', range, '', 100), enabled: has('field') });
  const actions = useQuery({ ...suggestQuery(projectId, 'action', ''), enabled: has('action') });
  const people = useQuery({ ...suggestQuery(projectId, 'impersonator', ''), enabled: has('person') });
  const types = useQuery({ ...suggestQuery(projectId, 'target.type', ''), enabled: has('recordType') });
  return {
    field: current(fields)?.values.filter((option) => option.value),
    action: current(actions)?.values,
    person: current(people)?.values,
    recordType: current(types)?.values,
  };
}

/** Builds one support question and searches for it. Mount it when it opens: `initial` is read once. */
export function QuestionForm({
  projectId,
  range,
  initial,
  onAsk,
}: {
  projectId: string;
  range: string;
  initial: { id: ExplorerQuestionId; draft: QuestionDraft };
  onAsk: (question: ExplorerQuestion) => void;
}) {
  const formId = useId();
  const [id, setId] = useState(initial.id);
  const [draft, setDraft] = useState(initial.draft);
  const [checked, setChecked] = useState(false);
  const { inputs } = explorerQuestion(id);
  const options = useOptions(projectId, range, inputs);
  const missing = checked ? missingInputs(id, draft) : [];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const question = buildQuestion(id, draft);
    if (question) {
      onAsk(question);
      return;
    }
    setChecked(true);
    const [first] = missingInputs(id, draft);
    if (first) document.getElementById(`${formId}-${first}`)?.focus();
  };

  return (
    <form className="grid grid-cols-2 gap-3" noValidate onSubmit={submit}>
      <div className="col-span-2 flex flex-col gap-1.5">
        <Label htmlFor={`${formId}-question`}>Question</Label>
        <NativeSelect
          className="w-full"
          id={`${formId}-question`}
          onChange={(event) => {
            setId(event.target.value as ExplorerQuestionId);
            setChecked(false);
          }}
          value={id}
        >
          {EXPLORER_QUESTIONS.map((question) => (
            <NativeSelectOption key={question.id} value={question.id}>
              {question.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {inputs.map((input) => {
        const inputId = `${formId}-${input}`;
        const suggested = options[input];
        const error = missing.includes(input) ? INPUT[input].missing : null;
        return (
          <div className={PAIRED.includes(input) ? 'flex min-w-0 flex-col gap-1.5' : 'col-span-2 flex flex-col gap-1.5'} key={input}>
            <Label htmlFor={inputId}>{INPUT[input].label}</Label>
            <Input
              aria-describedby={error ? `${inputId}-error` : undefined}
              aria-invalid={Boolean(error) || undefined}
              autoComplete="off"
              id={inputId}
              list={suggested?.length ? `${inputId}-options` : undefined}
              maxLength={input === 'recordType' ? 64 : 256}
              onChange={(event) => setDraft((previous) => ({ ...previous, [input]: event.target.value }))}
              value={draft[input] ?? ''}
            />
            {suggested?.length ? (
              <datalist id={`${inputId}-options`}>
                {suggested.map((option) => (
                  <option key={option.value} label={option.label === option.value ? undefined : option.label} value={option.value} />
                ))}
              </datalist>
            ) : null}
            {error ? (
              <p className="text-destructive text-xs" id={`${inputId}-error`}>
                {error}
              </p>
            ) : null}
          </div>
        );
      })}
      <Button className="col-span-2" type="submit">
        Search events
      </Button>
    </form>
  );
}
