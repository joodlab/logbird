import type * as React from 'react';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import type { ButtonProps as ButtonPrimitiveProps } from '@ui-sdk/react/button';
import { cva, type VariantProps } from 'class-variance-authority';
import { Loader2Icon } from 'lucide-react';

import { renderWithSlot } from '../../lib/part-slot';
import { cn } from '../../lib/utils';

const buttonVariants = cva(
  "group/button inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap text-center transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-hidden active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary/80',
        outline:
          'border-border bg-background shadow-xs hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50',
        secondary:
          'bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground',
        ghost: 'hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50',
        destructive:
          'bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40',
        link: 'text-primary underline-offset-4 hover:underline',
      },
      size: {
        default:
          'h-(--control-size-default) gap-1.5 px-2.5 in-data-[slot=button-group]:rounded-md has-data-[icon=inline-end]:pe-2 has-data-[icon=inline-start]:ps-2',
        xs: "h-6 whitespace-nowrap gap-1 rounded-[min(var(--radius-md),8px)] px-2 text-xs in-data-[slot=button-group]:rounded-md has-data-[icon=inline-end]:pe-1.5 has-data-[icon=inline-start]:ps-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: 'h-(--control-size-compact) gap-1.5 px-2.5 in-data-[slot=button-group]:rounded-md has-data-[icon=inline-end]:pe-1.5 has-data-[icon=inline-start]:ps-1.5',
        lg: 'h-(--control-size-large) gap-1.5 px-3 has-data-[icon=inline-end]:pe-2 has-data-[icon=inline-start]:ps-2',
        icon: 'size-(--control-size-default)',
        'icon-xs': "size-6 rounded-[min(var(--radius-md),8px)] in-data-[slot=button-group]:rounded-md [&_svg:not([class*='size-'])]:size-3",
        'icon-sm': 'size-(--control-size-compact) in-data-[slot=button-group]:rounded-md',
        'icon-lg': 'size-(--control-size-large)',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

type ButtonProps = Omit<ButtonPrimitiveProps, 'className' | 'children' | 'onClick'> &
  VariantProps<typeof buttonVariants> & {
    className?: string;
    children?: React.ReactNode;
    /** Names the slot, for wrappers like a sidebar trigger. Defaults to "button". */
    'data-slot'?: string;
    /**
     * A plain click handler. Its return value is ignored, so an async handler does not make the button pending: use
     * `loading` for that.
     */
    onClick?: React.MouseEventHandler<HTMLButtonElement>;
    /**
     * Pending: disables the button and shows a spinner over its content. The content stays laid out (transparent, still
     * the accessible name), so the button keeps its size and its neighbours do not move.
     */
    loading?: boolean;
  };

function Button({
  className,
  variant = 'default',
  size = 'default',
  loading = false,
  disabled,
  children,
  onClick,
  render,
  'data-slot': slot,
  ...props
}: ButtonProps) {
  return (
    <ButtonPrimitive
      aria-busy={loading || undefined}
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      disabled={disabled || loading}
      render={renderWithSlot('button', 'button', slot, render)}
      onClick={
        onClick &&
        ((event) => {
          onClick(event as React.MouseEvent<HTMLButtonElement>);
        })
      }
      {...props}
    >
      {loading ? (
        // One grid cell holds both, so the spinner overlays the content without positioning the button itself (a caller's
        // absolute/fixed/sticky classes keep working). gap-[inherit] passes the button's gap through to the content.
        <span className="inline-grid place-items-center gap-[inherit]">
          <span className="col-start-1 row-start-1 inline-flex items-center justify-center gap-[inherit] opacity-0">{children}</span>
          <Loader2Icon aria-hidden className="col-start-1 row-start-1 animate-spin" />
        </span>
      ) : (
        children
      )}
    </ButtonPrimitive>
  );
}

export { Button, buttonVariants };
