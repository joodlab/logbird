'use client';

import * as React from 'react';
import {
  Dialog as SheetPrimitive,
  DialogBackdrop as SheetPrimitiveBackdrop,
  DialogClose as SheetPrimitiveClose,
  DialogContent as SheetPrimitiveContent,
  DialogDescription as SheetPrimitiveDescription,
  DialogTitle as SheetPrimitiveTitle,
  DialogTrigger as SheetPrimitiveTrigger,
} from '@ui-sdk/react/dialog';

import { cn } from '../../lib/utils';
import { Button } from './button';
import { toSdkFocus, useOverlayContainer, type OverlayFocusTarget } from './overlay';
import { XIcon } from 'lucide-react';

function Sheet({ container, ...props }: React.ComponentProps<typeof SheetPrimitive>) {
  return <SheetPrimitive container={useOverlayContainer(container)} {...props} />;
}

function SheetTrigger({ ...props }: React.ComponentProps<typeof SheetPrimitiveTrigger>) {
  return <SheetPrimitiveTrigger {...props} />;
}

function SheetClose({ ...props }: React.ComponentProps<typeof SheetPrimitiveClose>) {
  return <SheetPrimitiveClose {...props} />;
}

function SheetOverlay({ className, ...props }: React.ComponentProps<typeof SheetPrimitiveBackdrop>) {
  return (
    <SheetPrimitiveBackdrop
      className={cn(
        'fixed inset-0 z-50 bg-black/15 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 dark:bg-black/40',
        className,
      )}
      {...props}
    />
  );
}

function SheetContent({
  className,
  children,
  side = 'right',
  initialFocus,
  finalFocus,
  showCloseButton = true,
  ...props
}: Omit<React.ComponentProps<typeof SheetPrimitiveContent>, 'initialFocus' | 'finalFocus' | 'children'> & {
  side?: 'top' | 'right' | 'bottom' | 'left';
  /** Where focus goes on open: a ref, an element, a selector, `false` to leave it, or a function returning one. */
  initialFocus?: OverlayFocusTarget;
  /** Where focus goes on close: a ref, an element, a selector, `false` to leave it, or a function returning one. */
  finalFocus?: OverlayFocusTarget;
  children?: React.ReactNode;
  showCloseButton?: boolean;
}) {
  return (
    <>
      <SheetOverlay />
      <SheetPrimitiveContent
        data-side={side}
        className={cn(
          'fixed z-50 flex flex-col gap-4 bg-popover bg-clip-padding text-sm text-popover-foreground shadow-lg transition duration-200 ease-in-out data-ending-style:opacity-0 data-starting-style:opacity-0 data-[side=bottom]:inset-x-0 data-[side=bottom]:bottom-0 data-[side=bottom]:h-auto data-[side=bottom]:border-t data-[side=bottom]:data-ending-style:translate-y-[2.5rem] data-[side=bottom]:data-starting-style:translate-y-[2.5rem] data-[side=left]:inset-y-0 data-[side=left]:left-0 data-[side=left]:h-full data-[side=left]:w-3/4 data-[side=left]:border-e data-[side=left]:data-ending-style:translate-x-[-2.5rem] rtl:data-[side=left]:data-ending-style:-translate-x-[-2.5rem] data-[side=left]:data-starting-style:translate-x-[-2.5rem] rtl:data-[side=left]:data-starting-style:-translate-x-[-2.5rem] data-[side=right]:inset-y-0 data-[side=right]:right-0 data-[side=right]:h-full data-[side=right]:w-3/4 data-[side=right]:border-s data-[side=right]:data-ending-style:translate-x-[2.5rem] rtl:data-[side=right]:data-ending-style:-translate-x-[2.5rem] data-[side=right]:data-starting-style:translate-x-[2.5rem] rtl:data-[side=right]:data-starting-style:-translate-x-[2.5rem] data-[side=top]:inset-x-0 data-[side=top]:top-0 data-[side=top]:h-auto data-[side=top]:border-b data-[side=top]:data-ending-style:translate-y-[-2.5rem] data-[side=top]:data-starting-style:translate-y-[-2.5rem] data-[side=left]:sm:max-w-sm data-[side=right]:sm:max-w-sm',
          className,
        )}
        finalFocus={toSdkFocus(finalFocus)}
        initialFocus={toSdkFocus(initialFocus)}
        {...props}
      >
        {children}
        {showCloseButton && (
          <SheetPrimitiveClose render={<Button variant="ghost" className="absolute top-4 end-4" size="icon-sm" />}>
            <XIcon />
            <span className="sr-only">Close</span>
          </SheetPrimitiveClose>
        )}
      </SheetPrimitiveContent>
    </>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="sheet-header" className={cn('flex flex-col gap-1.5 p-4', className)} {...props} />;
}

function SheetFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="sheet-footer" className={cn('mt-auto flex flex-col gap-2 p-4', className)} {...props} />;
}

function SheetTitle({ className, ...props }: React.ComponentProps<typeof SheetPrimitiveTitle>) {
  return <SheetPrimitiveTitle className={cn('font-medium text-foreground', className)} {...props} />;
}

function SheetDescription({ className, ...props }: React.ComponentProps<typeof SheetPrimitiveDescription>) {
  return <SheetPrimitiveDescription className={cn('text-sm text-muted-foreground', className)} {...props} />;
}

export { Sheet, SheetTrigger, SheetClose, SheetContent, SheetHeader, SheetFooter, SheetTitle, SheetDescription };
