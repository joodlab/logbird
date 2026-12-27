import type { CaseDetail, CaseSearch } from '@logbird/contracts';
import { EmptyState, ErrorState } from '@logbird/ui/components/states';
import { Button } from '@logbird/ui/components/ui/button';
import { NativeSelect, NativeSelectOption } from '@logbird/ui/components/ui/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '@logbird/ui/components/ui/popover';
import { Skeleton } from '@logbird/ui/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@logbird/ui/components/ui/tooltip';
import { cn } from '@logbird/ui/lib/utils';
import { useInfiniteQuery } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { toast } from 'sonner';
import { caseSearchQuery, useCaseChange } from '@/lib/api/cases';
import { formatNumber } from '@/lib/format';
import { placeholderKeys } from '@/lib/placeholders';
import { buildQuestion, EMPTY_QUESTION, INPUT_LABELS, matchOf, QUESTIONS, type QuestionForm, recordLabel } from './case-copy';
import { changeProblem } from './case-evidence';
import { EventLine, Field, TextInput } from './parts';

const OWN_QUERY = 'query';
const WINDOWS = [
  { days: 30, label: 'Last 30 days' },
  { days: 90, label: 'Last 90 days' },
  { days: 365, label: 'Last 12 months' },
] as const;
type Asked = Omit<CaseSearch, 'cursor'>;

/**
 * Asks a question inside the case. Every search runs in the case's tenant and environment, whatever the query says.
 * What is typed here can name a customer's values, so it stays in the page and is sent in a request body, never the URL.
 */
export function CaseSearchPanel({ projectId, detail }: { projectId: string; detail: CaseDetail }) {
  const ids = useId();
  const [mode, setMode] = useState<QuestionForm['id'] | typeof OWN_QUERY>('changed');
  const [form, setForm] = useState<QuestionForm>(EMPTY_QUESTION);
  const [query, setQuery] = useState('');
  const [days, setDays] = useState<number>(30);
  const [missing, setMissing] = useState<readonly string[]>([]);
  const [asked, setAsked] = useState<Asked | null>(null);
  const spec = QUESTIONS.find((question) => question.id === mode);
  const offered = QUESTIONS.filter((question) => !question.needsRecord || detail.record);

  const submit = (submitted: FormEvent) => {
    submitted.preventDefault();
    const to = new Date();
    const range = { from: new Date(to.getTime() - days * 86_400_000).toISOString(), to: to.toISOString() };
    if (mode === OWN_QUERY) {
      if (query.trim()) setAsked({ q: query, ...range });
      return;
    }
    const built = buildQuestion({ ...form, id: mode }, detail.record);
    if ('missing' in built) return setMissing(built.missing);
    setMissing([]);
    setAsked({ question: built.question, ...range });
  };

  return (
    <div className="flex flex-col gap-4">
      <form className="flex flex-wrap items-end gap-3" noValidate onSubmit={submit}>
        <Field className="w-full sm:w-72" id={`${ids}-question`} label={detail.record ? `Question about ${recordLabel(detail.record)}` : 'Question'}>
          <NativeSelect
            className="w-full"
            id={`${ids}-question`}
            onChange={(change) => {
              setMode(change.target.value as typeof mode);
              setMissing([]);
            }}
            value={mode}
          >
            {offered.map((question) => (
              <NativeSelectOption key={question.id} value={question.id}>
                {question.label}
              </NativeSelectOption>
            ))}
            <NativeSelectOption value={OWN_QUERY}>My own query</NativeSelectOption>
          </NativeSelect>
        </Field>
        {mode === OWN_QUERY ? (
          <TextInput className="w-full sm:w-96" id={`${ids}-query`} label="Query" mono onChange={setQuery} value={query} />
        ) : (
          spec?.inputs.map((input) =>
            input === 'direction' ? (
              <Field className="w-full sm:w-40" id={`${ids}-direction`} key={input} label={INPUT_LABELS.direction}>
                <NativeSelect
                  className="w-full"
                  id={`${ids}-direction`}
                  onChange={(change) => setForm({ ...form, direction: change.target.value as QuestionForm['direction'] })}
                  value={form.direction}
                >
                  <NativeSelectOption value="increased">Raised</NativeSelectOption>
                  <NativeSelectOption value="decreased">Lowered</NativeSelectOption>
                </NativeSelect>
              </Field>
            ) : (
              <TextInput
                className="w-full sm:w-48"
                error={missing.includes(input) ? `Enter the ${INPUT_LABELS[input].toLowerCase()}.` : undefined}
                id={`${ids}-${input}`}
                key={input}
                label={spec.required?.includes(input) ? INPUT_LABELS[input] : `${INPUT_LABELS[input]} (optional)`}
                mono
                onChange={(value) => setForm({ ...form, [input]: value })}
                value={form[input]}
              />
            ),
          )
        )}
        <Field className="w-full sm:w-40" id={`${ids}-window`} label="Time range">
          <NativeSelect className="w-full" id={`${ids}-window`} onChange={(change) => setDays(Number(change.target.value))} value={days}>
            {WINDOWS.map((window) => (
              <NativeSelectOption key={window.days} value={window.days}>
                {window.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
        <Button type="submit" variant="outline">
          Search
        </Button>
      </form>
      {asked ? (
        <Results
          asked={asked}
          detail={detail}
          onEditQuery={(q) => {
            setMode(OWN_QUERY);
            setQuery(q);
          }}
          projectId={projectId}
        />
      ) : null}
    </div>
  );
}

function Results({
  projectId,
  detail,
  asked,
  onEditQuery,
}: {
  projectId: string;
  detail: CaseDetail;
  asked: Asked;
  onEditQuery: (q: string) => void;
}) {
  const results = useInfiniteQuery(caseSearchQuery(projectId, detail.id, asked));
  const change = useCaseChange(projectId, detail);
  const editable = detail.permissions.edit && detail.status === 'open';
  const inCase = new Set(detail.evidence.map((entry) => entry.eventId));
  if (results.isPending)
    return (
      <div aria-busy="true" className="flex flex-col gap-2">
        {placeholderKeys(4).map((key) => (
          <Skeleton className="h-12 w-full" key={key} />
        ))}
      </div>
    );
  if (results.isError) return <ErrorState error={results.error} onRetry={() => results.refetch()} size="sm" title="Could not run this search" />;
  const first = results.data.pages[0];
  if (!first) return null;
  const events = results.data.pages.flatMap((page) => page.data.map((event) => ({ event, match: matchOf(page.matches, event.id) })));
  return (
    <div className="flex flex-col gap-3" data-testid="case-search-results">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span>
          {formatNumber(first.total)}
          {first.totalExact ? '' : ' or more'} {first.total === 1 && first.totalExact ? 'event' : 'events'}
        </span>
        <code className="wrap-anywhere min-w-0 font-mono text-muted-foreground text-xs">{first.q}</code>
        {asked.question ? (
          <Button onClick={() => onEditQuery(first.q)} size="xs" variant="ghost">
            Edit query
          </Button>
        ) : null}
        {first.limits.length ? (
          <Popover>
            <PopoverTrigger render={<Button size="xs" variant="ghost" />}>What this cannot show</PopoverTrigger>
            <PopoverContent align="start" className="w-96 max-w-[calc(100vw-2rem)]">
              <ul className="flex list-disc flex-col gap-1.5 ps-4 text-sm">
                {first.limits.map((limit) => (
                  <li key={limit}>{limit}</li>
                ))}
              </ul>
            </PopoverContent>
          </Popover>
        ) : null}
      </div>
      {first.firstStep ? (
        <p className="text-muted-foreground text-xs">
          Looked in {formatNumber(first.firstStep.operations)} operations where the action succeeded
          {first.firstStep.complete ? '.' : '. More operations matched than were searched.'}
        </p>
      ) : null}
      {events.length === 0 ? (
        <div className="rounded-xl border border-dashed">
          <EmptyState size="sm" title="No events found in this time range" />
        </div>
      ) : (
        <ul className="divide-y rounded-xl border bg-card shadow-xs">
          {events.map(({ event, match }) => (
            <li className="px-4 py-3" key={event.id}>
              <EventLine event={event} projectId={projectId}>
                {match === 'undecided' ? (
                  <Marker className="text-outcome-denied-foreground" label="Undecided">
                    A hidden value, an unnamed record or a shortened change list leaves it open whether this event answers the question.
                  </Marker>
                ) : match === 'no' ? (
                  <Marker className="text-muted-foreground" label="Not a match">
                    The query found this event, but no single change in it meets the whole question.
                  </Marker>
                ) : null}
                {inCase.has(event.id) ? (
                  <span className="text-muted-foreground text-xs">In this case</span>
                ) : editable ? (
                  <Button
                    disabled={change.isPending}
                    onClick={() =>
                      change.mutate([{ kind: 'evidence', set: [{ eventId: event.id }] }], {
                        onError: (error) => toast.error('Could not add the event', { description: changeProblem(error) }),
                      })
                    }
                    size="xs"
                    variant="outline"
                  >
                    Add to case
                  </Button>
                ) : null}
              </EventLine>
            </li>
          ))}
        </ul>
      )}
      {results.hasNextPage ? (
        <Button className="self-start" loading={results.isFetchingNextPage} onClick={() => results.fetchNextPage()} size="sm" variant="outline">
          Show more
        </Button>
      ) : null}
    </div>
  );
}

/** One word about a result. Its reason opens on hover, focus and press. */
function Marker({ label, className, children }: { label: string; className: string; children: ReactNode }) {
  return (
    <Tooltip toggleable>
      <TooltipTrigger
        className={cn('cursor-default rounded-sm text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring', className)}
        type="button"
      >
        {label}
      </TooltipTrigger>
      <TooltipContent>{children}</TooltipContent>
    </Tooltip>
  );
}
