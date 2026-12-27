import type { AuditEvent, CaseGap } from '@logbird/contracts';
import { OutcomeBadge } from '@logbird/ui/components/badges';
import { Input } from '@logbird/ui/components/ui/input';
import { Label } from '@logbird/ui/components/ui/label';
import { cn } from '@logbird/ui/lib/utils';
import { Link } from '@tanstack/react-router';
import type { ComponentProps, ReactNode } from 'react';
import { ActionName } from '@/components/action-name';
import { Timestamp } from '@/components/timestamp';
import { eventSentence } from '@/lib/events';
import { formatTerm } from '@/lib/query-language';
import { type CasesSearch, GAP_LABELS } from './case-copy';

/** A reason is part of the record of a safeguard, a request and a schedule; the server takes 3 to 500 characters. */
export const REASON_ERROR = 'Say why, in at least 3 characters.';

/** One label, the control, and its error once there is one. */
export function Field({
  id,
  label,
  error,
  children,
  className,
}: {
  id: string;
  label: string;
  error?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error ? (
        <p className="text-destructive text-xs" id={`${id}-error`} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function TextInput({
  id,
  label,
  error,
  onChange,
  className,
  mono,
  ...props
}: { id: string; label: string; error?: string; onChange: (value: string) => void; mono?: boolean } & Omit<
  ComponentProps<typeof Input>,
  'id' | 'onChange'
>) {
  return (
    <Field className={className} error={error} id={id} label={label}>
      <Input
        aria-describedby={error ? `${id}-error` : undefined}
        aria-invalid={Boolean(error) || undefined}
        autoComplete="off"
        className={mono ? 'font-mono' : undefined}
        id={id}
        onChange={(event) => onChange(event.target.value)}
        spellCheck={false}
        {...props}
      />
    </Field>
  );
}

/** A link inside the cases page. `search` replaces the page's whole state, so every link says where it lands. */
export function CasesLink({ projectId, search, ...props }: { projectId: string; search: CasesSearch } & Omit<ComponentProps<'a'>, 'href'>) {
  return <Link params={{ projectId }} search={search} to="/p/$projectId/cases" {...props} />;
}

/**
 * The tab strip of the settings pages, driven by a search parameter instead of a path. On a phone the tabs sit closer
 * together, so the four sections of a case fit a 360 px screen; anything narrower scrolls the strip.
 */
export function SearchTabs<T extends string>({
  label,
  tabs,
  active,
  projectId,
  searchFor,
}: {
  label: string;
  tabs: readonly { value: T; label: string }[];
  active: T;
  projectId: string;
  searchFor: (value: T) => CasesSearch;
}) {
  return (
    <nav aria-label={label} className="-mb-px flex overflow-x-auto border-b sm:gap-1">
      {tabs.map((tab) => (
        <CasesLink
          aria-current={tab.value === active ? 'page' : undefined}
          className={cn(
            'relative shrink-0 whitespace-nowrap rounded-t-md px-1.5 pt-1 pb-2.5 text-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-3',
            tab.value === active
              ? 'text-foreground after:absolute after:inset-x-1.5 after:bottom-0 after:h-0.5 after:rounded-full after:bg-brand sm:after:inset-x-2'
              : 'text-muted-foreground',
          )}
          key={tab.value}
          projectId={projectId}
          search={searchFor(tab.value)}
        >
          {tab.label}
        </CasesLink>
      ))}
    </nav>
  );
}

/** One event as a line: when, what, and its sentence. The name opens the event in the Explorer. */
export function EventLine({ projectId, event, children }: { projectId: string; event: AuditEvent; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-start gap-3">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Link
            className="min-w-0 truncate rounded-sm text-sm outline-none hover:underline hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring/50"
            params={{ projectId }}
            search={{ q: formatTerm('id', event.id), ev: event.id }}
            to="/p/$projectId/events"
          >
            {eventSentence(event)}
          </Link>
          {event.outcome === 'success' ? null : <OutcomeBadge outcome={event.outcome} />}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-muted-foreground text-xs">
          <Timestamp iso={event.timestamp} />
          <ActionName action={event.action} />
        </div>
      </div>
      {children ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </div>
  );
}

/** What the evidence leaves open. */
export function GapList({ gaps, className }: { gaps: readonly Pick<CaseGap, 'code'>[]; className?: string }) {
  if (!gaps.length) return null;
  return (
    <ul className={cn('flex flex-col gap-0.5 text-muted-foreground text-xs', className)} data-testid="case-gaps">
      {gaps.map((gap) => (
        <li key={gap.code}>{GAP_LABELS[gap.code]}</li>
      ))}
    </ul>
  );
}
