import {
  type ParsedQueryToken,
  parseQueryExpression,
  QUERY_BYTES,
  QueryError,
  compileQuestion,
  queryFieldAtoms,
  type QueryLang,
  quoteQueryValue,
  SQL_MAX_QUERY_BYTES,
} from '@logbird/contracts';
import { Button } from '@logbird/ui/components/ui/button';
import { Kbd } from '@logbird/ui/components/ui/kbd';
import { Popover, PopoverContent, PopoverTrigger } from '@logbird/ui/components/ui/popover';
import { SegmentedControl, SegmentedControlItem } from '@logbird/ui/components/ui/segmented-control';
import { Tooltip, TooltipContent, TooltipTrigger } from '@logbird/ui/components/ui/tooltip';
import type { ControlSize } from '@logbird/ui/lib/control';
import { cn } from '@logbird/ui/lib/utils';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { MessageCircleQuestionIcon, SearchIcon, XIcon } from 'lucide-react';
import { type KeyboardEvent, type Ref, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { suggestQuery, viewsQuery } from '@/lib/api/queries';
import { coreField, sqlColumn } from '@/lib/query-catalog';
import type { QueryProblem } from '@/lib/query-error';
import { neighbourSafeInsert } from '@/lib/query-language';
import { applyFixes, fixesOnSubmit, suggestedConversion } from '@/lib/query-lint';
import { buildQuestion, type ExplorerQuestion, type ExplorerQuestionId, questionDraft } from '@/lib/query-questions';
import { translateQueryToSql } from '@/lib/query-translate';
import { useRecentQueries } from '@/lib/recent-queries';
import { tokenizeSql } from '@/lib/sql-language';
import { HighlightedText } from './highlighted';
import { QueryHelp } from './query-help';
import { QuestionForm } from './question-form';
import { SuggestionPanel } from './suggestion-panel';
import { type Suggestion, useCompletions } from './use-completions';

/** The /suggest field behind a highlighted field / column suggestion, if it has values worth prefetching. */
function valueSourceFor(s: Suggestion): string | null {
  if (s.kind === 'key') {
    const core = coreField(s.label);
    return core && core.suggest !== 'none' ? core.key : null;
  }
  if (s.kind === 'attr' && !s.label.startsWith("attributes['")) return s.label;
  if (s.kind === 'column') return sqlColumn(s.label)?.suggestField ?? null;
  return null;
}

export interface QueryInputHandle {
  focus: () => void;
  /** The text field, for callers that hand focus back to the bar (a dialog's final focus, an emptied grid). */
  element: () => HTMLElement | null;
}

export interface QueryInputProps {
  projectId: string;
  range: string;
  /** Submitted query (URL state). */
  value: string;
  lang: QueryLang;
  onSubmit: (q: string, lang: QueryLang) => void;
  /** Show the Query | SQL toggle. */
  allowSql?: boolean;
  /** Offer the project's saved views in the suggestion panel (the main explorer, not embedded timelines). */
  views?: boolean;
  /** Offer the support questions (the main explorer). Called with the one the reader asked; `value` must then become its query. */
  onAsk?: (question: ExplorerQuestion) => void;
  /** The question `value` answers, to edit in the form. */
  question?: ExplorerQuestion;
  /** Server rejection of `value`; its span is underlined while the text is unchanged. */
  problem?: QueryProblem | null;
  placeholder?: string;
  /** Height of one line on the shared control scale (packages/ui lib/control.ts); `sm` in toolbars. */
  size?: ControlSize;
  className?: string;
  ref?: Ref<QueryInputHandle>;
}

const PLACEHOLDER: Record<QueryLang, string> = {
  query: 'action:booking.* attempt:>2 -tenant:*',
  sql: "job_attempt > 2 AND attributes['metadata.channel'] = 'whatsapp'",
};

/*
 * Heights follow the shared control scale (packages/ui lib/control.ts): one line of text plus the border is exactly
 * --query-bar-height (the size's --control-size-* token, 44px on touch). Everything else is derived from it: the
 * inner controls (mode toggle, clear, help) fill the height minus the border and the group inset, and the icons sit on
 * the first line. No hand-set pixel heights.
 */
const SIZE: Record<ControlSize, string> = {
  sm: '[--query-bar-height:var(--control-size-compact)]',
  default: '[--query-bar-height:var(--control-size-default)]',
  lg: '[--query-bar-height:var(--control-size-large)]',
};
const INNER = '[--query-bar-inner:calc(var(--query-bar-height)-2px-2*var(--control-group-inset))]';
/** Mirror and textarea must share every metric that affects wrapping (20px line). */
const TEXT = 'px-2.5 py-[calc((var(--query-bar-height)-2px-1.25rem)/2)] font-mono text-[13px] leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]';
/** A 16px icon centred on the first line. */
const FIRST_LINE_ICON = 'mt-[calc((var(--query-bar-height)-2px-1rem)/2)]';

/** Preserve the meaning of saved queries with literal CRs before passing them to a textarea. */
export function editorQuery(value: string, lang: QueryLang): string {
  if (!value.includes('\r')) return value;
  let literals: { start: number; end: number }[];
  const regexKeys = new Map<number, string>();
  if (lang === 'sql') {
    literals = tokenizeSql(value).filter(({ kind }) => kind === 'string' || kind === 'quotedIdent');
  } else {
    const tokens: ParsedQueryToken[] = [];
    try {
      for (const { key } of queryFieldAtoms(parseQueryExpression(value, tokens))) {
        if (key.kind === 'regex' && key.value.includes('\r')) regexKeys.set(key.start, quoteQueryValue(key.value));
      }
    } catch (error) {
      if (!(error instanceof QueryError)) throw error;
    }
    literals = tokens.filter(({ start, kind }) => (kind === 'value' && value[start] === '"') || kind === 'regex');
  }
  let start = 0;
  let text = '';
  for (const literal of literals) {
    text += value.slice(start, literal.start).replace(/\r\n?/g, '\n');
    // A slash-delimited field name keeps `\r` as two characters (regex bodies do not decode it), so escaping its CR
    // would rename the field: it becomes the same name quoted, where `\r` does decode back to a CR.
    const quotedKey = regexKeys.get(literal.start);
    text +=
      quotedKey ??
      value.slice(literal.start, literal.end).replace(/\\([\s\S])|\r/g, (raw, escaped) => (raw === '\r' || escaped === '\r' ? '\\r' : raw));
    start = literal.end;
  }
  text += value.slice(start).replace(/\r\n?/g, '\n');
  const bytes = new TextEncoder().encode(text).byteLength;
  if (lang === 'sql') return bytes > SQL_MAX_QUERY_BYTES ? value : text;
  if (bytes > QUERY_BYTES) {
    // Migrated enrichment keys have a prefix allowance. Let the parser decide whether the escaped draft still fits.
    try {
      parseQueryExpression(text);
    } catch (error) {
      if (!(error instanceof QueryError)) throw error;
      return value;
    }
  }
  return text;
}

/**
 * Query bar: a transparent auto-growing textarea over a syntax-highlighted mirror (no editor dependency, same
 * metrics, so the caret and selection line up), with a suggestion panel that follows the caret (recent queries,
 * saved views, fields, operators, values ranked by frequency), a syntax hint row, Lucene/KQL conversions, a
 * Query | SQL mode toggle and inline server errors.
 *
 * Keyboard: ↑/↓ move through the suggestions and Enter after moving (or on a partly typed name) accepts, as in the APG
 * combobox pattern; Enter otherwise runs, Ctrl/⌘+Enter always runs, Esc closes, Ctrl+Space reopens, Shift+Delete forgets
 * the highlighted recent query. → at the end of the text also accepts: that is the shell / address-bar inline-completion
 * convention, not APG (where → only moves the caret), so it never fires mid-text or with a selection. Tab never edits
 * the query: focus moves on and the panel closes. The keys are described to screen readers on focus (a static
 * `aria-describedby`), and each accepted suggestion is announced politely.
 */
export function QueryInput({
  projectId,
  range,
  value,
  lang,
  onSubmit,
  allowSql = false,
  views: showViews = false,
  onAsk,
  question,
  problem,
  placeholder,
  size = 'default',
  className,
  ref,
}: QueryInputProps) {
  const editorValue = useMemo(() => editorQuery(value, lang), [value, lang]);
  const [draft, setDraft] = useState(editorValue);
  const [caret, setCaret] = useState(0);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  /** The reader moved to the highlighted row with the arrows, so Enter means "pick this" (hovering does not count). */
  const [navigated, setNavigated] = useState(false);
  /** The question form, open on this question. */
  const [form, setForm] = useState<ExplorerQuestionId | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const navigate = useNavigate();
  const listId = `qi-list-${lang}`;
  // Polite announcement of the last accepted suggestion (a zero-width toggle repeats identical ones).
  const [announcement, setAnnouncement] = useState('');

  useImperativeHandle(ref, () => ({ focus: () => inputRef.current?.focus(), element: () => inputRef.current }), []);
  // re-sync the draft when the submitted query or its language changes
  useEffect(() => setDraft(editorValue), [editorValue, lang]);

  const recent = useRecentQueries(projectId);
  const views = useQuery({ ...viewsQuery(projectId), enabled: showViews && open, staleTime: 60_000 });
  const completions = useCompletions({
    projectId,
    range,
    lang,
    draft,
    caret,
    open,
    recent: recent.items,
    views: showViews ? views.data : undefined,
    questions: Boolean(onAsk),
  });
  // A filter offered for the text search that just ran (`action=booked` → `action:booked`), shown until the text changes.
  // Worked out live, so it appears once the project's field names arrive even when they arrive after the run.
  const [offerFor, setOfferFor] = useState<string | null>(editorValue);
  // A search that ran from outside the bar (a link, Undo) gets its offer too.
  useEffect(() => setOfferFor(editorValue), [editorValue]);
  const offer = useMemo(() => {
    if (offerFor === null || lang !== 'query' || draft !== offerFor) return null;
    const text = suggestedConversion(draft, completions.fixes);
    return text ? { q: draft, text } : null;
  }, [offerFor, lang, draft, completions.fixes]);
  const offerShown = offer !== null;
  const { suggestions, hint } = completions;
  const showPanel = open && (suggestions.length > 0 || Boolean(hint?.parts.length));
  const showList = showPanel && suggestions.length > 0;
  const activeIndex = Math.min(active, Math.max(0, suggestions.length - 1));
  const activeSuggestion = showList ? suggestions[activeIndex] : undefined;

  // Reset the highlight, and any row chosen with the arrows, whenever the rows change: a row that moved into the chosen
  // place (field names arriving, values loading) was never chosen.
  // The completed span is part of it: the same rows for another term (`action:` here, `outcome:` there) are new rows.
  const span = 'from' in completions.context ? `${completions.context.from}-${completions.context.to}` : '';
  const shape = `${completions.context.kind}:${span}|${suggestions.map((s) => s.id).join(' ')}`;
  // keyed on the list's shape on purpose
  useEffect(() => {
    setActive(0);
    setNavigated(false);
  }, [shape]);
  useEffect(() => {
    if (showList) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, showList, listId]);

  // Warm the value cache for the highlighted field, so accepting `field:` shows its values without a spinner.
  const queryClient = useQueryClient();
  const warmField = activeSuggestion ? valueSourceFor(activeSuggestion) : null;
  useEffect(() => {
    if (!warmField) return;
    const timer = setTimeout(() => queryClient.prefetchQuery(suggestQuery(projectId, warmField, '')), 120);
    return () => clearTimeout(timer);
  }, [warmField, projectId, queryClient]);

  /* The caret is restored synchronously after React commits the new text, before the next keystroke. */
  const pendingCaret = useRef<number | null>(null);
  const [edit, setEdit] = useState(0);
  useLayoutEffect(() => {
    const el = inputRef.current;
    const next = pendingCaret.current;
    if (!el || next === null || edit === 0) return;
    pendingCaret.current = null;
    el.focus();
    el.setSelectionRange(next, next);
    setCaret(next);
  }, [edit]);

  const setText = (text: string, nextCaret: number) => {
    pendingCaret.current = nextCaret;
    setDraft(text);
    setNavigated(false);
    setEdit((n) => n + 1);
  };

  const submit = (q = draft, nextLang = lang) => {
    setOpen(false);
    // Exactly what was typed, spaces included.
    let text = q;
    let ran: string | null = null;
    // Familiar Lucene / KQL spellings are converted when the query runs only when the server would reject them as
    // typed. A query it accepts runs exactly as typed; a KQL-looking one gets the filter offered beside the bar instead.
    if (nextLang === 'query' && q === draft) {
      const fixes = fixesOnSubmit(draft, completions.fixes);
      ran = fixes.length ? null : draft;
      if (fixes.length) {
        const original = text;
        text = applyFixes(draft, fixes);
        setText(text, text.length);
        toast('Converted to Logbird syntax', {
          description: text,
          action: { label: 'Undo', onClick: () => onSubmit(original, nextLang) },
        });
      }
    }
    setOfferFor(ran);
    if (text.trim()) recent.add(text, nextLang);
    onSubmit(text, nextLang);
  };

  /** The reader chose the offered filter: run it, with Undo back to the text search. */
  const applyOffer = () => {
    if (!offer) return;
    const original = offer.q;
    setText(offer.text, offer.text.length);
    setOfferFor(null);
    recent.add(offer.text, 'query');
    onSubmit(offer.text, 'query');
    toast('Converted to Logbird syntax', { description: offer.text, action: { label: 'Undo', onClick: () => onSubmit(original, 'query') } });
  };

  const ask = (asked: ExplorerQuestion) => {
    const { q } = compileQuestion(asked);
    setForm(null);
    setOpen(false);
    // Asking the same question again drops an edit that never ran.
    setDraft(q);
    recent.add(q, 'query');
    onAsk?.(asked);
  };

  const accept = (s: Suggestion) => {
    if (s.id === 'loading') return;
    if (s.question) {
      const complete = buildQuestion(s.question, {});
      if (complete) ask(complete);
      else {
        setOpen(false);
        setForm(s.question);
      }
      return;
    }
    if (s.view) {
      setOpen(false);
      const v = s.view;
      navigate({
        to: '/p/$projectId/events',
        params: { projectId },
        search: {
          q: v.state.q || undefined,
          lang: v.state.lang === 'sql' ? ('sql' as const) : undefined,
          range: v.state.range,
          cols: v.state.columns?.join(',') || undefined,
          view: v.id,
        },
      });
      return;
    }
    // Accepting changes only the term at the caret: never a separator or quote that changes how a neighbour parses.
    const whole = s.from === 0 && s.to >= draft.length;
    const insert =
      lang === 'query' && !whole
        ? neighbourSafeInsert(draft, s.from, s.to, s.insert, s.caret - s.from, s.kind === 'value', s.kind !== 'keyword' && s.kind !== 'snippet')
        : s.insert;
    if (insert === null) return;
    const text = draft.slice(0, s.from) + insert + draft.slice(s.to);
    setText(text, Math.max(s.from, s.caret - (s.insert.length - insert.length)));
    setAnnouncement((prev) => `Inserted ${s.insert.trim() || s.label}${prev.endsWith('​') ? '' : '​'}`);
    if (s.run) {
      submit(text);
      return;
    }
    // Stay open: the next suggestions (values after `key:`, the next term after a value) follow the caret.
    setOpen(true);
  };

  const switchLang = (next: QueryLang) => {
    if (next === lang) return;
    const text = draft.trim();
    const restore = { label: 'Undo', onClick: () => onSubmit(text, lang) };
    if (!text) {
      submit('', next);
    } else if (next === 'sql') {
      const sql = translateQueryToSql(applyFixes(draft, fixesOnSubmit(draft, completions.fixes)));
      if (!sql) {
        toast.error('Could not switch to SQL', { description: 'This filter has no exact SQL translation. Your query is still active.' });
      } else if (new TextEncoder().encode(sql).byteLength > SQL_MAX_QUERY_BYTES) {
        toast.error('Could not switch to SQL', {
          description: `The translation exceeds the ${SQL_MAX_QUERY_BYTES}-byte SQL limit. Shorten the filter and try again. Your query is still active.`,
        });
      } else {
        submit(sql, 'sql');
        toast.success('Translated to SQL', { description: sql, action: restore });
      }
    } else {
      submit('', 'query');
      toast('SQL expression cleared', { description: 'SQL is not translated back to the query language.', action: restore });
    }
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Confirming an IME candidate is never a command: not running, not choosing a row, not applying the offer.
    if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) return;
    if (e.key === 'Enter' && e.altKey && offerShown) {
      e.preventDefault();
      applyOffer();
      return;
    }
    if (e.key === ' ' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      setOpen(true);
      return;
    }
    if (showList && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setNavigated(true);
      const n = suggestions.length;
      setActive((i) => (e.key === 'ArrowDown' ? (Math.min(i, n - 1) + 1) % n : (Math.min(i, n - 1) - 1 + n) % n));
      return;
    }
    if (showList && e.key === 'Delete' && e.shiftKey && activeSuggestion?.recent) {
      e.preventDefault();
      recent.remove(activeSuggestion.recent.q, activeSuggestion.recent.lang);
      return;
    }
    // Tab is left alone: a keyboard user leaving the bar must never rewrite the query (WCAG 3.2.2). Blur closes the panel.
    if (e.key === 'ArrowRight' && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && activeSuggestion && activeSuggestion.id !== 'loading') {
      // → completes like a shell or an address bar: the highlighted row, only from the end of the text, so moving the
      // caret through the query still works.
      const el = e.currentTarget;
      const at = el.selectionStart;
      const collapsed = at === el.selectionEnd;
      const atEnd = at === draft.length;
      if (collapsed && atEnd) {
        e.preventDefault();
        accept(activeSuggestion);
        return;
      }
    }
    if (e.key === 'Enter') {
      if (e.shiftKey && lang === 'sql' && !(showList && navigated)) return; // newline
      e.preventDefault();
      // Plain Enter runs what the reader typed. Only a suggestion the reader moved to with the arrows is accepted: the
      // first row, highlighted by default, is never taken as chosen (→ at the end of the text is the accept key).
      if (activeSuggestion && activeSuggestion.id !== 'loading' && !e.metaKey && !e.ctrlKey && navigated) {
        accept(activeSuggestion);
        return;
      }
      submit();
      return;
    }
    if (e.key === 'Escape') {
      if (showPanel) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      } else {
        inputRef.current?.blur();
      }
    }
  };

  const showProblem = Boolean(problem) && draft === editorValue;
  const keptCarriageReturns = draft === editorValue && editorValue.includes('\r');
  const error = showProblem && draft === value ? { start: problem?.details?.start ?? null, end: problem?.details?.end ?? null } : null;

  return (
    <div className={cn('relative min-w-0 flex-1', SIZE[size], INNER, className)}>
      <div
        className={cn(
          'relative flex min-h-(--query-bar-height) items-start rounded-md border bg-background shadow-xs transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30 dark:bg-input/30',
          showProblem && 'border-destructive/50 focus-within:border-destructive/60 focus-within:ring-destructive/20',
        )}
      >
        {allowSql ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <SegmentedControl
                  aria-label="Query language"
                  className="m-(--control-group-inset) shrink-0 flex-nowrap [--segmented-height:var(--query-bar-inner)]!"
                  size="sm"
                  role="group"
                />
              }
            >
              {(['query', 'sql'] as const).map((l) => (
                <SegmentedControlItem
                  active={lang === l}
                  className="px-2 text-[11.5px]"
                  key={l}
                  onClick={() => switchLang(l)}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                      e.preventDefault();
                      switchLang(lang === 'sql' ? 'query' : 'sql');
                    }
                  }}
                >
                  {l === 'sql' ? 'SQL' : 'Query'}
                </SegmentedControlItem>
              ))}
            </TooltipTrigger>
            <TooltipContent>{lang === 'sql' ? 'SQL mode: a ClickHouse WHERE expression' : 'Query language (Lucene-like)'}</TooltipContent>
          </Tooltip>
        ) : (
          <SearchIcon className={cn('pointer-events-none ms-3 size-4 shrink-0 text-muted-foreground', FIRST_LINE_ICON)} />
        )}
        {lang === 'sql' ? (
          <span
            className={cn('shrink-0 select-none ps-1.5 font-mono font-semibold text-[10.5px] text-syntax-keyword/70 tracking-wide', FIRST_LINE_ICON)}
          >
            WHERE
          </span>
        ) : null}
        {/* The query syntax is left-to-right in every locale: → at the end accepts, and the mirror lines up with the text. */}
        <div className="relative grid max-h-[9.75rem] min-w-0 flex-1 grid-cols-[minmax(0,1fr)] overflow-y-auto overflow-x-hidden" dir="ltr">
          <div aria-hidden className={cn(TEXT, 'pointer-events-none [grid-area:1/1]')}>
            {draft ? (
              <>
                <HighlightedText error={error} lang={lang} typingAt={open ? caret : undefined} value={draft} warnings={completions.fixes} />
                {/* Keep a trailing newline measurable so the mirror grows with the textarea. */}
                {'​'}
              </>
            ) : (
              // One line only: a block placeholder plus the newline guard would make the empty bar two lines tall.
              <span className="block truncate whitespace-nowrap text-muted-foreground">{placeholder ?? PLACEHOLDER[lang]}</span>
            )}
          </div>
          <textarea
            aria-activedescendant={showList ? `${listId}-${activeIndex}` : undefined}
            aria-autocomplete="list"
            aria-controls={listId}
            aria-describedby={keptCarriageReturns ? `${listId}-keys ${listId}-cr` : `${listId}-keys`}
            aria-expanded={showList}
            aria-invalid={showProblem || undefined}
            aria-label={lang === 'sql' ? 'SQL WHERE expression' : 'Query'}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            className={cn(
              TEXT,
              'h-full w-full resize-none overflow-hidden bg-transparent text-transparent caret-foreground outline-none [grid-area:1/1] selection:bg-brand/25 selection:text-transparent',
            )}
            data-lang={lang}
            dir="ltr"
            onBlur={() => setTimeout(() => setOpen(false), 120)}
            onChange={(e) => {
              const { value: edited, selectionStart } = e.currentTarget;
              setDraft(edited);
              setCaret(selectionStart);
              setNavigated(false);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onKeyDown={onKeyDown}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            ref={inputRef}
            role="combobox"
            rows={1}
            spellCheck={false}
            value={draft}
          />
        </div>
        <div className="flex shrink-0 items-center gap-0.5 pe-(--control-group-inset) pt-(--control-group-inset)">
          {draft ? (
            <button
              aria-label="Clear query"
              className="flex size-(--query-bar-inner) items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => {
                setDraft('');
                submit('');
              }}
              type="button"
            >
              <XIcon className="size-3.5" />
            </button>
          ) : null}
          {onAsk && lang === 'query' ? (
            <Popover onOpenChange={(next) => setForm(next ? (question?.id ?? 'value_changed') : null)} open={form !== null}>
              <PopoverTrigger
                render={
                  <button
                    aria-label="Ask a question"
                    className="flex size-(--query-bar-inner) items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                    title="Ask a question"
                    type="button"
                  />
                }
              >
                <MessageCircleQuestionIcon className="size-3.5" />
              </PopoverTrigger>
              <PopoverContent align="end" aria-label="Ask a question" className="w-[min(22rem,calc(100vw-2rem))]">
                {form ? (
                  <QuestionForm
                    initial={{ id: form, draft: question?.id === form ? questionDraft(question) : {} }}
                    onAsk={ask}
                    projectId={projectId}
                    range={range}
                  />
                ) : null}
              </PopoverContent>
            </Popover>
          ) : null}
          <QueryHelp
            lang={lang}
            onInsert={(example) => {
              setText(example, example.length);
              setOpen(false);
            }}
            projectId={projectId}
          />
          <Kbd className="me-1 hidden md:inline-flex">/</Kbd>
        </div>
      </div>
      {keptCarriageReturns ? (
        <output className="mt-1.5 block text-muted-foreground text-xs" id={`${listId}-cr`}>
          Escaping carriage returns would exceed the byte limit. Enter runs the original query. Editing or copying may change its line endings.
        </output>
      ) : null}
      {offerShown && offer ? (
        <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground text-xs" data-testid="query-conversion">
          <span>
            Searched for the text as typed. Did you mean the filter <code className="font-mono text-foreground">{offer.text}</code>?
          </span>
          <Button onClick={applyOffer} size="xs" variant="outline">
            Use the filter
          </Button>
          <Kbd className="hidden md:inline-flex">Alt+Enter</Kbd>
        </p>
      ) : null}
      <span className="sr-only" id={`${listId}-keys`}>
        Arrows choose a suggestion and Enter inserts the one chosen; Right arrow at the end of the text inserts the one shown. Otherwise Enter runs
        the query exactly as typed. Escape closes.
      </span>
      <span aria-live="polite" className="sr-only">
        {announcement}
      </span>
      {showPanel ? (
        <SuggestionPanel
          active={activeIndex}
          hint={hint}
          lang={lang}
          listId={listId}
          loading={completions.loading}
          stale={completions.stale}
          onAccept={accept}
          onHover={(i) => {
            // Hovering only highlights a row: Enter never takes it as chosen (a click or the arrows do), so a row the reader
            // moved to with the arrows stops being chosen once the pointer highlights another.
            if (i !== activeIndex) {
              setActive(i);
              setNavigated(false);
            }
          }}
          onRemoveRecent={(r) => recent.remove(r.q, r.lang)}
          suggestions={suggestions}
        />
      ) : null}
    </div>
  );
}
