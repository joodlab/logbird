import { createMemoryClient, type ViewerClient } from '@logbird/embed';
import { LogbirdHistory, type LogbirdHistoryProps } from '@logbird/embed/react';
import { useHydrated } from '@tanstack/react-router';
import { demo, demoEvents, demoScope } from '../content/demo';
import { DEMO_ACTIVITY, DEMO_RECORD, type DemoSearch, demoSearchOf, demoViewOf } from '../lib/demo-view';

// Words and sample data: content/demo.ts. This file is layout only (content-modules.test.ts).
type View = LogbirdHistoryProps['view'];

const labels = {
  recordType: (type: string) => demo.recordTypes[type],
  field: (field: string) => demo.fields[field],
};
const startViews = [
  { search: DEMO_RECORD, label: demo.views.record },
  { search: DEMO_ACTIVITY, label: demo.views.activity },
];
/** The sample is dated from the reader's clock, which the prerendered page does not have: made once, in the browser. */
let sample: ViewerClient | undefined;
const sampleClient = () => {
  sample ??= createMemoryClient(demoEvents(Date.now()), { scope: demoScope });
  return sample;
};
const sameSearch = (a: DemoSearch, b: DemoSearch) => a.view === b.view && a.type === b.type && a.id === b.id;

/**
 * The history kit on sample data. The view is in the URL, so a link or a reload opens the same one. The page is one
 * static file for every URL, so the URL applies after mount, like the contact form's query (lib/hydration.test.ts).
 */
export function DemoHistory({ search, onSearch }: { search: DemoSearch; onSearch: (search: DemoSearch) => void }) {
  const client = useHydrated() ? sampleClient() : undefined;
  const shown = client ? search : DEMO_RECORD;
  const onNavigate = (view: View) => {
    onSearch(demoSearchOf(view));
    return false;
  };
  return (
    <div className="flex flex-col gap-6">
      <fieldset className="inline-flex items-center gap-0.5 self-start rounded-full border bg-background p-0.5">
        <legend className="sr-only">{demo.viewsLabel}</legend>
        {startViews.map((start) => (
          <button
            aria-pressed={sameSearch(shown, start.search)}
            className="inline-flex min-h-9 items-center rounded-full px-3.5 text-muted-foreground text-sm transition-colors hover:text-foreground aria-pressed:bg-muted aria-pressed:text-foreground"
            key={start.label}
            onClick={() => onSearch(start.search)}
            type="button"
          >
            {start.label}
          </button>
        ))}
      </fieldset>
      {/* The space of the loaded history, so nothing below moves when it appears. */}
      <div className="demo-history min-h-[40rem]">
        {client ? (
          <LogbirdHistory categories={demo.categories} client={client} labels={labels} onNavigate={onNavigate} view={demoViewOf(shown)} />
        ) : (
          <noscript>{demo.noScript}</noscript>
        )}
      </div>
    </div>
  );
}
