import { Tooltip, TooltipContent, TooltipTrigger } from '@logbird/ui/components/ui/tooltip';
import { cn } from '@logbird/ui/lib/utils';
import { InfoIcon } from 'lucide-react';
import type { ReactNode } from 'react';

/** A secondary explanation behind an info button: opens on hover, focus and press (touch screens too). */
export function HelpTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip toggleable>
      <TooltipTrigger
        aria-label={`About ${label}`}
        className="relative inline-flex size-4 shrink-0 cursor-default items-center justify-center rounded-full text-muted-foreground outline-none after:absolute after:-inset-1.5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        type="button"
      >
        <InfoIcon aria-hidden className="size-3.5" />
      </TooltipTrigger>
      <TooltipContent className="block font-normal leading-relaxed">{children}</TooltipContent>
    </Tooltip>
  );
}

/** Settings block: title, the control that acts on the whole block, then its content. */
export function SettingsSection({
  title,
  description,
  help,
  action,
  children,
  footer,
  tone = 'default',
  className,
}: {
  title: string;
  /** Only what the reader must know before acting. */
  description?: ReactNode;
  /** Secondary explanation, behind an info button beside the title. */
  help?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  tone?: 'default' | 'danger';
  className?: string;
}) {
  return (
    <section className={cn('overflow-hidden rounded-xl border bg-card shadow-xs', tone === 'danger' && 'border-destructive/30', className)}>
      <div className="flex flex-col gap-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex items-center gap-1.5">
              <h2 className={cn('font-semibold text-[15px]', tone === 'danger' && 'text-destructive')}>{title}</h2>
              {help ? <HelpTip label={title.toLowerCase()}>{help}</HelpTip> : null}
            </div>
            {description ? <div className="text-muted-foreground text-sm">{description}</div> : null}
          </div>
          {action}
        </div>
        {children}
      </div>
      {footer ? (
        <div className={cn('flex items-center justify-end gap-2 border-t bg-muted/30 px-5 py-3', tone === 'danger' && 'bg-destructive/[0.03]')}>
          {footer}
        </div>
      ) : null}
    </section>
  );
}
