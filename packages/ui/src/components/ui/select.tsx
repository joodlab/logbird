'use client';

import * as React from 'react';
import {
  Select as SelectPrimitive,
  SelectContent as SelectContentPrimitive,
  SelectGroup as SelectGroupPrimitive,
  SelectGroupLabel as SelectGroupLabelPrimitive,
  SelectItem as SelectItemPrimitive,
  SelectItemIndicator as SelectItemIndicatorPrimitive,
  SelectItemText as SelectItemTextPrimitive,
  SelectList as SelectListPrimitive,
  SelectScrollDownArrow as SelectScrollDownArrowPrimitive,
  SelectScrollUpArrow as SelectScrollUpArrowPrimitive,
  SelectSeparator as SelectSeparatorPrimitive,
  SelectTrigger as SelectTriggerPrimitive,
  SelectValue as SelectValuePrimitive,
  type SelectItemProps as SelectItemPrimitiveProps,
  type SelectItemState,
} from '@ui-sdk/react/select';
import type { PartProps } from '@ui-sdk/react/primitive';

import type { ControlSize } from '../../lib/control';
import { cn } from '../../lib/utils';
import { ChevronDownIcon, CheckIcon, ChevronUpIcon } from 'lucide-react';

// Parts keep their own `data-slot` (select-trigger, select-value, select-content,
// select-item, select-group, select-group-label, …): ui-sdk finds parts by it.

/** Keeps a state-function className working while adding our base classes. */
function withBase<State>(base: string, className: string | ((state: State) => string | undefined) | undefined) {
  return typeof className === 'function' ? (state: State) => cn(base, className(state)) : cn(base, className);
}

const Select = SelectPrimitive;

function SelectGroup({ className, ...props }: React.ComponentProps<typeof SelectGroupPrimitive>) {
  return <SelectGroupPrimitive className={withBase('scroll-my-1 p-1', className)} {...props} />;
}

function SelectValue({ className, ...props }: React.ComponentProps<typeof SelectValuePrimitive>) {
  return <SelectValuePrimitive className={withBase('flex flex-1 text-start', className)} {...props} />;
}

function SelectTrigger({
  className,
  size = 'default',
  children,
  ...props
}: React.ComponentProps<typeof SelectTriggerPrimitive> & {
  /** Control scale (lib/control.ts). */
  size?: ControlSize;
}) {
  return (
    <SelectTriggerPrimitive
      data-size={size}
      className={withBase(
        "flex w-fit items-center justify-between gap-1.5 rounded-md border border-input bg-transparent pe-2 ps-2.5 text-sm whitespace-nowrap shadow-xs transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-disabled:cursor-not-allowed data-disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-placeholder:text-muted-foreground data-[size=default]:h-(--control-size-default) data-[size=sm]:h-(--control-size-compact) data-[size=lg]:h-(--control-size-large) *:data-[slot=select-value]:truncate *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-1.5 dark:bg-input/30 dark:hover:bg-input/50 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      {(state) => (
        <>
          {typeof children === 'function' ? children(state) : children}
          <ChevronDownIcon aria-hidden="true" className="pointer-events-none size-4 text-muted-foreground" />
        </>
      )}
    </SelectTriggerPrimitive>
  );
}

function SelectContent({
  className,
  children,
  side = 'bottom',
  sideOffset = 4,
  align = 'center',
  alignOffset = 0,
  alignItemWithTrigger = true,
  ...props
}: Omit<React.ComponentProps<typeof SelectContentPrimitive>, 'children'> & {
  children?: React.ReactNode;
}) {
  // The list scrolls inside the content, so the scroll arrows stay pinned to
  // its edges; `--available-height` doesn't inherit, so the content holds the
  // max height and the list flexes within it.
  return (
    <SelectContentPrimitive
      side={side}
      sideOffset={sideOffset}
      align={align}
      alignOffset={alignOffset}
      alignItemWithTrigger={alignItemWithTrigger}
      data-align-trigger={alignItemWithTrigger}
      className={withBase(
        'relative isolate z-50 flex max-h-(--available-height) w-(--anchor-width) min-w-36 origin-(--transform-origin) flex-col overflow-hidden rounded-md bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 data-[align-trigger=true]:animate-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-ending-style:animate-out data-ending-style:fade-out-0 data-ending-style:zoom-out-95',
        className,
      )}
      {...props}
    >
      <SelectScrollUpButton />
      <SelectListPrimitive className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">{children}</SelectListPrimitive>
      <SelectScrollDownButton />
    </SelectContentPrimitive>
  );
}

function SelectLabel({ className, ...props }: React.ComponentProps<typeof SelectGroupLabelPrimitive>) {
  // shadcn's SelectLabel is a group heading. ui-sdk's own `SelectLabel` is the
  // field label that names the trigger, which this API doesn't expose.
  return <SelectGroupLabelPrimitive className={withBase('px-2 py-1.5 text-xs text-muted-foreground', className)} {...props} />;
}

type SelectItemProps<T = string> = Omit<PartProps<'div', SelectItemState>, 'value' | 'defaultValue' | 'onChange' | 'onSelect' | 'children'> &
  SelectItemPrimitiveProps<T> & {
    children?: React.ReactNode;
  };

function SelectItem<T = string>({ className, children, ...props }: SelectItemProps<T>) {
  return (
    <SelectItemPrimitive<T>
      className={withBase(
        "relative flex w-full cursor-pointer items-center gap-2 rounded-sm py-1.5 pe-8 ps-2 text-sm outline-none select-none focus:outline-hidden focus:forced-colors:-outline-offset-2 focus:bg-accent focus:text-accent-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground not-data-[variant=destructive]:data-highlighted:**:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className,
      )}
      {...props}
    >
      <SelectItemTextPrimitive className="flex flex-1 shrink-0 gap-2 whitespace-nowrap">{children}</SelectItemTextPrimitive>
      <SelectItemIndicatorPrimitive className="pointer-events-none absolute end-2 flex size-4 items-center justify-center">
        <CheckIcon aria-hidden="true" className="pointer-events-none" />
      </SelectItemIndicatorPrimitive>
    </SelectItemPrimitive>
  );
}

function SelectSeparator({ className, ...props }: React.ComponentProps<typeof SelectSeparatorPrimitive>) {
  return <SelectSeparatorPrimitive className={withBase('pointer-events-none -mx-1 my-1 h-px bg-border', className)} {...props} />;
}

function SelectScrollUpButton({ className, ...props }: React.ComponentProps<typeof SelectScrollUpArrowPrimitive>) {
  return (
    <SelectScrollUpArrowPrimitive
      className={withBase(
        "absolute inset-x-0 top-0 z-10 flex w-full cursor-default items-center justify-center bg-popover py-1 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      <ChevronUpIcon aria-hidden="true" />
    </SelectScrollUpArrowPrimitive>
  );
}

function SelectScrollDownButton({ className, ...props }: React.ComponentProps<typeof SelectScrollDownArrowPrimitive>) {
  return (
    <SelectScrollDownArrowPrimitive
      className={withBase(
        "absolute inset-x-0 bottom-0 z-10 flex w-full cursor-default items-center justify-center bg-popover py-1 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      <ChevronDownIcon aria-hidden="true" />
    </SelectScrollDownArrowPrimitive>
  );
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
};
