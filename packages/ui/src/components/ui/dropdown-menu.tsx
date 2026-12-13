'use client';

import * as React from 'react';
import {
  Menu as MenuPrimitive,
  MenuCheckboxItem as MenuCheckboxItemPrimitive,
  MenuContent as MenuContentPrimitive,
  MenuGroup as MenuGroupPrimitive,
  MenuItem as MenuItemPrimitive,
  MenuItemIndicator as MenuItemIndicatorPrimitive,
  MenuRadioGroup as MenuRadioGroupPrimitive,
  MenuRadioItem as MenuRadioItemPrimitive,
  MenuSeparator as MenuSeparatorPrimitive,
  MenuSub as MenuSubPrimitive,
  MenuSubContent as MenuSubContentPrimitive,
  MenuSubTrigger as MenuSubTriggerPrimitive,
  MenuTrigger as MenuTriggerPrimitive,
} from '@ui-sdk/react/menu';

import { cn } from '../../lib/utils';
import { ChevronRightIcon, CheckIcon } from 'lucide-react';

// Parts keep their own `data-slot` (menu-trigger, menu-content, menu-item, …):
// ui-sdk finds parts by it, so these wrappers don't pass the shadcn names.

/** Keeps a state-function className working while adding our base classes. */
function withBase<State>(base: string, className: string | ((state: State) => string | undefined) | undefined) {
  return typeof className === 'function' ? (state: State) => cn(base, className(state)) : cn(base, className);
}

const DropdownMenu = MenuPrimitive;
const DropdownMenuTrigger = MenuTriggerPrimitive;

const contentClassName =
  'z-50 max-h-(--available-height) w-(--anchor-width) min-w-32 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-md bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-ending-style:animate-out data-ending-style:overflow-hidden data-ending-style:fade-out-0 data-ending-style:zoom-out-95';

function DropdownMenuContent({
  align = 'start',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 4,
  className,
  ...props
}: React.ComponentProps<typeof MenuContentPrimitive>) {
  return (
    <MenuContentPrimitive
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      className={withBase(contentClassName, className)}
      {...props}
    />
  );
}

function DropdownMenuGroup(props: React.ComponentProps<typeof MenuGroupPrimitive>) {
  return <MenuGroupPrimitive {...props} />;
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<'div'> & {
  inset?: boolean;
}) {
  // A standalone label (plain div) that works with or without a group, as
  // before. Keyboard navigation and typeahead skip it.
  return (
    <div
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn('px-2 py-1.5 text-xs font-medium text-muted-foreground data-inset:ps-8', className)}
      {...props}
    />
  );
}

const itemHighlight = 'focus:bg-accent focus:text-accent-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground';

function DropdownMenuItem({
  className,
  inset,
  variant = 'default',
  ...props
}: React.ComponentProps<typeof MenuItemPrimitive> & {
  inset?: boolean;
  variant?: 'default' | 'destructive';
}) {
  return (
    <MenuItemPrimitive
      data-inset={inset}
      data-variant={variant}
      destructive={variant === 'destructive'}
      className={withBase(
        cn(
          'group/dropdown-menu-item relative flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none focus:outline-hidden focus:forced-colors:-outline-offset-2',
          itemHighlight,
          "not-data-[variant=destructive]:focus:**:text-accent-foreground not-data-[variant=destructive]:data-highlighted:**:text-accent-foreground data-inset:ps-8 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive data-[variant=destructive]:data-highlighted:bg-destructive/10 data-[variant=destructive]:data-highlighted:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 dark:data-[variant=destructive]:data-highlighted:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-[variant=destructive]:*:[svg]:text-destructive",
        ),
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuSub(props: React.ComponentProps<typeof MenuSubPrimitive>) {
  return <MenuSubPrimitive {...props} />;
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof MenuSubTriggerPrimitive> & {
  inset?: boolean;
}) {
  return (
    <MenuSubTriggerPrimitive
      data-inset={inset}
      className={withBase(
        cn(
          'flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none focus:outline-hidden focus:forced-colors:-outline-offset-2',
          itemHighlight,
          "focus:**:text-accent-foreground data-highlighted:**:text-accent-foreground data-inset:ps-8 data-open:bg-accent data-open:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        ),
        className,
      )}
      {...props}
    >
      {(state) => (
        <>
          {typeof children === 'function' ? children(state) : children}
          <ChevronRightIcon aria-hidden="true" className="rtl:rotate-180 ms-auto" />
        </>
      )}
    </MenuSubTriggerPrimitive>
  );
}

function DropdownMenuSubContent({
  // ui-sdk opens submenus beside their trigger (mirrored in RTL) and lines
  // their first item up with it by default, so no offsets are forced here.
  className,
  ...props
}: React.ComponentProps<typeof MenuSubContentPrimitive>) {
  return <MenuSubContentPrimitive className={withBase(cn(contentClassName, 'w-auto min-w-[96px] shadow-lg'), className)} {...props} />;
}

const checkableItemClassName = cn(
  'relative flex cursor-pointer items-center gap-2 rounded-sm py-1.5 pe-8 ps-2 text-sm outline-none select-none focus:outline-hidden focus:forced-colors:-outline-offset-2',
  itemHighlight,
  "focus:**:text-accent-foreground data-highlighted:**:text-accent-foreground data-inset:ps-8 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
);

function DropdownMenuCheckboxItem({
  className,
  children,
  inset,
  value,
  ...props
}: Omit<React.ComponentProps<typeof MenuCheckboxItemPrimitive>, 'value'> & {
  /** Identifies the item in the menu's `onCheckedChange`. Generated when omitted. */
  value?: string;
  inset?: boolean;
}) {
  const fallbackValue = React.useId();
  return (
    <MenuCheckboxItemPrimitive data-inset={inset} value={value ?? fallbackValue} className={withBase(checkableItemClassName, className)} {...props}>
      {(state) => (
        <>
          <span className="pointer-events-none absolute end-2 flex items-center justify-center" data-slot="dropdown-menu-checkbox-item-indicator">
            <MenuItemIndicatorPrimitive>
              <CheckIcon aria-hidden="true" />
            </MenuItemIndicatorPrimitive>
          </span>
          {typeof children === 'function' ? children(state) : children}
        </>
      )}
    </MenuCheckboxItemPrimitive>
  );
}

function DropdownMenuRadioGroup<T extends string = string>(props: React.ComponentProps<typeof MenuRadioGroupPrimitive<T>>) {
  return <MenuRadioGroupPrimitive<T> {...props} />;
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: React.ComponentProps<typeof MenuRadioItemPrimitive> & {
  inset?: boolean;
}) {
  return (
    <MenuRadioItemPrimitive data-inset={inset} className={withBase(checkableItemClassName, className)} {...props}>
      {(state) => (
        <>
          <span className="pointer-events-none absolute end-2 flex items-center justify-center" data-slot="dropdown-menu-radio-item-indicator">
            <MenuItemIndicatorPrimitive>
              <CheckIcon aria-hidden="true" />
            </MenuItemIndicatorPrimitive>
          </span>
          {typeof children === 'function' ? children(state) : children}
        </>
      )}
    </MenuRadioItemPrimitive>
  );
}

function DropdownMenuSeparator({ className, ...props }: React.ComponentProps<typeof MenuSeparatorPrimitive>) {
  return <MenuSeparatorPrimitive className={withBase('-mx-1 my-1 h-px bg-border', className)} {...props} />;
}

function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        'ms-auto text-xs tracking-widest text-muted-foreground group-focus/dropdown-menu-item:text-accent-foreground group-data-highlighted/dropdown-menu-item:text-accent-foreground',
        className,
      )}
      {...props}
    />
  );
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
};
