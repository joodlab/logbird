import type { ReactNode } from 'react';
import { cx } from '../../lib/cx';

/** A short, boxed note: a status, a category difference, or where a guarantee stops. Neutral by design. */
export function Callout({ title, children, className }: { title: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cx('panel flex min-w-0 flex-col gap-1.5 p-5 md:p-6', className)} role="note">
      <p className="font-semibold">{title}</p>
      <div className="body-copy text-muted-foreground leading-relaxed">{children}</div>
    </div>
  );
}
