import {
  TabsList as TabsListPrimitive,
  TabsPanel as TabsPanelPrimitive,
  Tabs as TabsPrimitive,
  TabsTab as TabsTabPrimitive,
} from '@ui-sdk/react/tabs';
import { cva, type VariantProps } from 'class-variance-authority';
import type * as React from 'react';

import { type ControlDensity, type ControlSize, controlSize } from '../../lib/control';
import { cn } from '../../lib/utils';

function Tabs({ className, orientation = 'horizontal', ...props }: React.ComponentProps<typeof TabsPrimitive>) {
  return (
    <TabsPrimitive
      data-slot="tabs"
      data-orientation={orientation}
      // The shadcn classes below key off `data-horizontal` / `data-vertical`; UI SDK only sets `data-orientation`.
      data-horizontal={orientation === 'horizontal' ? '' : undefined}
      data-vertical={orientation === 'vertical' ? '' : undefined}
      orientation={orientation}
      className={cn('group/tabs flex gap-2 data-horizontal:flex-col', className)}
      {...props}
    />
  );
}

const tabsListVariants = cva(
  'group/tabs-list inline-flex w-fit items-center justify-center rounded-lg p-(--control-tabs-inset) [--tabs-height:var(--control-size-default)] data-[size=sm]:[--tabs-height:var(--control-size-compact)] data-[size=lg]:[--tabs-height:var(--control-size-large)] text-muted-foreground group-data-horizontal/tabs:h-(--tabs-height) group-data-vertical/tabs:h-fit group-data-vertical/tabs:flex-col data-[variant=line]:rounded-none',
  {
    variants: {
      variant: {
        default: 'bg-muted',
        line: 'gap-1 bg-transparent',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

function TabsList({
  className,
  variant = 'default',
  size,
  density,
  ...props
}: React.ComponentProps<typeof TabsListPrimitive> &
  VariantProps<typeof tabsListVariants> & {
    /** Control scale (lib/control.ts); applies when the list is used as a control in a row. */
    size?: ControlSize;
    /** @deprecated use `size` ("compact" = "sm"). */
    density?: ControlDensity;
  }) {
  const resolved = controlSize(size, density);
  return (
    <TabsListPrimitive
      data-slot="tabs-list"
      data-variant={variant}
      data-size={resolved}
      data-density={resolved === 'sm' ? 'compact' : 'default'}
      className={cn(tabsListVariants({ variant }), className)}
      {...props}
    />
  );
}

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsTabPrimitive>) {
  return (
    <TabsTabPrimitive
      data-slot="tabs-trigger"
      className={cn(
        "relative inline-flex h-full flex-1 group-data-[variant=default]/tabs-list:group-data-horizontal/tabs:flex-auto group-data-vertical/tabs:h-auto items-center justify-center gap-1.5 rounded-md border border-transparent px-2 py-0 group-data-vertical/tabs:py-1 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all group-data-vertical/tabs:w-full group-data-vertical/tabs:justify-start hover:text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 has-data-[icon=inline-end]:pe-1.5 has-data-[icon=inline-start]:ps-1.5 aria-disabled:pointer-events-none aria-disabled:opacity-50 dark:text-muted-foreground dark:hover:text-foreground group-data-[variant=line]/tabs-list:data-selected:shadow-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        'group-data-[variant=line]/tabs-list:bg-transparent group-data-[variant=line]/tabs-list:data-selected:bg-transparent dark:group-data-[variant=line]/tabs-list:data-selected:border-transparent dark:group-data-[variant=line]/tabs-list:data-selected:bg-transparent',
        'data-selected:bg-primary/10 data-selected:text-primary dark:data-selected:border-transparent dark:data-selected:bg-primary/15 dark:data-selected:text-primary',
        'after:absolute after:bg-foreground after:opacity-0 after:transition-opacity group-data-horizontal/tabs:after:inset-x-0 group-data-horizontal/tabs:after:bottom-[-5px] group-data-horizontal/tabs:after:h-0.5 group-data-vertical/tabs:after:inset-y-0 group-data-vertical/tabs:after:-end-1 group-data-vertical/tabs:after:w-0.5 group-data-[variant=line]/tabs-list:data-selected:after:opacity-100',
        className,
      )}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPanelPrimitive>) {
  return <TabsPanelPrimitive data-slot="tabs-content" className={cn('flex-1 text-sm outline-none', className)} {...props} />;
}

export { Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants };
