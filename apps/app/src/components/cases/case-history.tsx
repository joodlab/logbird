import type { CaseHistoryEntry } from '@logbird/contracts';
import { Timestamp } from '@/components/timestamp';
import { historyLine } from './case-copy';

/** Everything that was done to the case, oldest first. A reopened case keeps its earlier resolutions here. */
export function CaseHistory({ history }: { history: readonly CaseHistoryEntry[] }) {
  return (
    <ol className="divide-y rounded-xl border bg-card shadow-xs" data-testid="case-history">
      {history.map((entry) => (
        <li className="flex flex-col gap-1 px-4 py-3 text-sm" key={entry.id}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <p>
              {entry.by?.name ?? 'A former member'} {historyLine(entry)}
            </p>
            <Timestamp className="text-muted-foreground text-xs" iso={entry.at} />
          </div>
          {entry.note ? <p className="wrap-anywhere whitespace-pre-wrap text-muted-foreground">{entry.note}</p> : null}
        </li>
      ))}
    </ol>
  );
}
