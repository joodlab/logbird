import type { ReactNode } from 'react';
import { cx as cn } from '../../lib/cx';

/** A page section on the site grid. `tone="sunken"` gives it the faint footer-like background. */
export function Section({
  id,
  children,
  className,
  tone = 'plain',
  labelledBy,
  compact = false,
}: {
  id?: string;
  children: ReactNode;
  className?: string;
  tone?: 'plain' | 'sunken';
  labelledBy?: string;
  /** Less vertical padding, for sections between product-tour rows. */
  compact?: boolean;
}) {
  return (
    <section
      aria-labelledby={labelledBy}
      className={cn(
        compact ? 'py-14 md:py-20' : 'py-20 md:py-28',
        tone === 'sunken' && 'border-y bg-[var(--surface-sunken)]',
        'scroll-mt-24',
        className,
      )}
      id={id}
    >
      <div className="container-site">{children}</div>
    </section>
  );
}

/** h2 + lead, used at the top of most sections. */
export function SectionHeader({
  id,
  title,
  lead,
  align = 'start',
  className,
  children,
}: {
  id: string;
  title: ReactNode;
  lead?: ReactNode;
  align?: 'start' | 'center';
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={cn('flex max-w-3xl flex-col gap-4', align === 'center' && 'mx-auto items-center text-center', className)}>
      <h2 className="h2" id={id}>
        {title}
      </h2>
      {lead ? <p className="lead">{lead}</p> : null}
      {children}
    </div>
  );
}

/** First block of an inner page: h1, lead and optional actions/aside. */
export function PageHero({
  title,
  lead,
  actions,
  aside,
  className,
}: {
  title: ReactNode;
  lead?: ReactNode;
  actions?: ReactNode;
  aside?: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('overflow-hidden border-b', className)}>
      <div
        className={cn(
          'container-site grid gap-10 pt-16 pb-16 md:pt-24 md:pb-20',
          aside && 'lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] lg:items-center',
        )}
      >
        <div className="flex max-w-3xl flex-col gap-5">
          <h1 className="h1">{title}</h1>
          {lead ? <p className="lead max-w-2xl">{lead}</p> : null}
          {actions ? <div className="flex flex-wrap gap-3 pt-2">{actions}</div> : null}
        </div>
        {aside ? <div className="min-w-0">{aside}</div> : null}
      </div>
    </section>
  );
}

/** Title + text item for feature grids. `compact` sets it smaller, for a column beside a capture. */
export function Feature({ title, children, compact = false }: { title: ReactNode; children: ReactNode; compact?: boolean }) {
  if (compact) {
    return (
      <div className="flex flex-col gap-1">
        <h3 className="font-semibold text-base">{title}</h3>
        <div className="body-copy text-muted-foreground text-sm leading-relaxed">{children}</div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <h3 className="h3">{title}</h3>
      <div className="body-copy text-muted-foreground leading-relaxed">{children}</div>
    </div>
  );
}
