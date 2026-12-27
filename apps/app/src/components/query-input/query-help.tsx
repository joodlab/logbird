import type { QueryLang } from '@logbird/contracts';
import { Kbd } from '@logbird/ui/components/ui/kbd';
import { Popover, PopoverContent, PopoverTrigger } from '@logbird/ui/components/ui/popover';

import { Link } from '@tanstack/react-router';
import { CircleHelpIcon } from 'lucide-react';
import { Fragment, useState } from 'react';
import { HighlightedText } from './highlighted';

interface Example {
  code: string;
  note: string;
}

const QUERY_SECTIONS: { title: string; rows: Example[] }[] = [
  {
    title: 'Match',
    rows: [
      { code: 'action:booking.*', note: 'Prefix with a trailing *' },
      { code: 'outcome:failure -env:staging', note: 'Both must match; - excludes' },
      { code: 'actor.name:"Lina Haddad"', note: 'Quote values with spaces' },
      { code: 'impersonator:* -tenant:*', note: 'Present / missing' },
      { code: 'metadata.channel:whatsapp', note: 'Any attribute key' },
    ],
  },
  {
    title: 'Compare',
    rows: [
      { code: 'attempt:>2', note: '> >= < <= on numbers and dates' },
      { code: 'attempt:[2 TO 5]', note: 'Inclusive range; { } excludes, * is open' },
      { code: 'occurredAt:>2026-11-01', note: 'Dates: YYYY-MM-DD or ISO-8601 (UTC)' },
    ],
  },
  {
    title: 'Changes',
    rows: [
      { code: 'change.after:status:PUBLISHED', note: 'A field and its new value' },
      { code: 'change.before:price:80 change.after:price:95', note: 'The old and the new value' },
      { code: 'changes.field:status', note: 'Any change of a field' },
      { code: 'record:page:12', note: 'Events about one record' },
    ],
  },
  {
    title: 'Patterns and groups',
    rows: [
      { code: 'action:/booking\\.(created|cancelled)/', note: 'RE2 regex, whole value' },
      { code: 'action:(booking.created OR booking.cancelled)', note: 'Any of these values' },
      { code: '-outcome:(failure OR denied)', note: 'None of these values' },
      { code: '(outcome:failure OR outcome:denied) attempt:>1', note: 'OR, AND, NOT and parentheses' },
    ],
  },
  {
    title: 'Coming from Lucene, Kibana or Datadog',
    rows: [
      { code: 'impersonator:*', note: '_exists_:impersonator works too' },
      { code: 'tenant:biz_7', note: 'tenant = biz_7 is converted; tenant=biz_7 is offered' },
      { code: '-outcome:success', note: 'outcome != success and !outcome:success too' },
      { code: 'attempt:>=2', note: 'attempt >= 2 is converted' },
      { code: 'a AND b', note: '&& and || work; operators are upper-case' },
    ],
  },
];

const SQL_SECTIONS: { title: string; rows: Example[] }[] = [
  {
    title: 'Columns and attributes',
    rows: [
      { code: 'job_attempt > 2', note: 'Any allowed column' },
      { code: "attributes['metadata.channel'] = 'whatsapp'", note: 'Attributes are Map(String, String)' },
      { code: "outcome IN ('failure', 'denied')", note: 'IN, LIKE, ILIKE, BETWEEN…' },
      { code: "toFloat64OrNull(attributes['duration_ms']) > 500", note: 'Cast attribute values to compare' },
    ],
  },
  {
    title: 'Arrays, strings, time',
    rows: [
      { code: "has(target_types, 'booking')", note: 'Array membership' },
      { code: "arrayExists(x -> startsWith(x, 'bk_'), target_ids)", note: 'Lambdas over arrays' },
      { code: "match(action, '^booking\\\\.')", note: 'RE2 regex' },
      { code: 'toHour(timestamp) BETWEEN 9 AND 17', note: 'Date functions (UTC)' },
    ],
  },
];

const KEYS: { keys: string; does: string; queryOnly?: boolean }[] = [
  { keys: 'Enter', does: 'Run the query, or use the suggestion you moved to' },
  { keys: '↑ ↓', does: 'Move through the suggestions' },
  { keys: '→', does: 'Use the highlighted suggestion at the end of the text' },
  { keys: 'Ctrl Space', does: 'Show suggestions' },
  { keys: 'Alt Enter', does: 'Use the filter offered under the bar', queryOnly: true },
];

/** Syntax cheat-sheet for the active mode. Clicking an example puts it in the query bar. */
export function QueryHelp({ lang, projectId, onInsert }: { lang: QueryLang; projectId: string; onInsert: (example: string) => void }) {
  const [open, setOpen] = useState(false);
  const sections = lang === 'sql' ? SQL_SECTIONS : QUERY_SECTIONS;
  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        render={
          <button
            aria-label={lang === 'sql' ? 'SQL syntax help' : 'Query syntax help'}
            className="flex size-(--query-bar-inner) items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            type="button"
          />
        }
      >
        <CircleHelpIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-[min(32rem,70svh)] w-[min(30rem,calc(100vw-2rem))] gap-3 overflow-y-auto p-3">
        <span className="font-medium text-sm">{lang === 'sql' ? 'SQL WHERE expression' : 'Query syntax'}</span>
        {sections.map((section) => (
          <div className="flex flex-col gap-0.5" key={section.title}>
            <span className="px-1.5 font-medium text-muted-foreground text-xs">{section.title}</span>
            {section.rows.map((row) => (
              <button
                className="group flex flex-col items-start gap-0.5 rounded-md px-1.5 py-1 text-start outline-none hover:bg-muted focus-visible:bg-muted sm:flex-row sm:items-baseline sm:gap-3"
                key={row.code}
                onClick={() => {
                  onInsert(row.code);
                  setOpen(false);
                }}
                type="button"
              >
                <code className="min-w-0 shrink-0 font-mono text-[12px] sm:max-w-[62%] sm:truncate">
                  <HighlightedText lang={lang} value={row.code} />
                </code>
                <span className="min-w-0 text-[11.5px] text-muted-foreground sm:ms-auto sm:truncate sm:text-end">{row.note}</span>
              </button>
            ))}
          </div>
        ))}
        {lang === 'sql' ? (
          <p className="px-1.5 text-muted-foreground text-xs">
            The expression runs read-only on this project and time range. Subqueries, table functions, SETTINGS, FORMAT, comments and semicolons are
            rejected.
          </p>
        ) : null}
        <div className="flex flex-col gap-1 px-1.5 text-xs" data-testid="query-keys-help">
          <span className="font-medium text-muted-foreground">Keys</span>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1">
            {KEYS.filter((key) => lang === 'query' || !key.queryOnly).map(({ keys, does }) => (
              <Fragment key={keys}>
                <dt>
                  <Kbd>{keys}</Kbd>
                </dt>
                <dd className="text-muted-foreground">{does}</dd>
              </Fragment>
            ))}
          </dl>
        </div>
        <Link
          className="self-start px-1.5 text-muted-foreground text-xs underline underline-offset-2 hover:text-foreground"
          hash="query"
          onClick={() => setOpen(false)}
          params={{ projectId }}
          to="/p/$projectId/docs"
        >
          Query reference
        </Link>
      </PopoverContent>
    </Popover>
  );
}
