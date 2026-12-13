'use client';

import * as React from 'react';
import {
  Dialog as DialogPrimitive,
  DialogBackdrop as DialogPrimitiveBackdrop,
  DialogClose as DialogPrimitiveClose,
  DialogContent as DialogPrimitiveContent,
  DialogDescription as DialogPrimitiveDescription,
  DialogTitle as DialogPrimitiveTitle,
  DialogTrigger as DialogPrimitiveTrigger,
} from '@ui-sdk/react/dialog';

import { cn } from '../../lib/utils';
import { Button } from './button';
import { toSdkFocus, useOverlayContainer, type OverlayFocusTarget } from './overlay';
import { XIcon } from 'lucide-react';

function Dialog({ container, ...props }: React.ComponentProps<typeof DialogPrimitive>) {
  return <DialogPrimitive container={useOverlayContainer(container)} {...props} />;
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitiveTrigger>) {
  return <DialogPrimitiveTrigger {...props} />;
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitiveClose>) {
  return <DialogPrimitiveClose {...props} />;
}

function DialogOverlay({ className, ...props }: React.ComponentProps<typeof DialogPrimitiveBackdrop>) {
  return (
    <DialogPrimitiveBackdrop
      className={cn(
        'fixed inset-0 isolate z-50 bg-black/10 duration-100 supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0',
        className,
      )}
      {...props}
    />
  );
}

type DialogContentProps = Omit<React.ComponentProps<typeof DialogPrimitiveContent>, 'initialFocus' | 'finalFocus' | 'children'> & {
  /** Where focus goes on open: a ref, an element, a selector, `false` to leave it, or a function returning one. */
  initialFocus?: OverlayFocusTarget;
  /** Where focus goes on close: a ref, an element, a selector, `false` to leave it, or a function returning one. */
  finalFocus?: OverlayFocusTarget;
  children?: React.ReactNode;
  showCloseButton?: boolean;
};

function DialogContent({ className, children, initialFocus, finalFocus, showCloseButton = true, ...props }: DialogContentProps) {
  return (
    <>
      <DialogOverlay />
      <DialogPrimitiveContent
        className={cn(
          'fixed top-1/2 start-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 rtl:translate-x-1/2 -translate-y-1/2 gap-6 rounded-xl bg-popover p-6 text-sm text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none sm:max-w-md data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
          className,
        )}
        finalFocus={toSdkFocus(finalFocus)}
        initialFocus={toSdkFocus(initialFocus)}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitiveClose render={<Button variant="ghost" className="absolute top-4 end-4" size="icon-sm" />}>
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitiveClose>
        )}
      </DialogPrimitiveContent>
    </>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="dialog-header" className={cn('flex flex-col gap-2', className)} {...props} />;
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<'div'> & {
  showCloseButton?: boolean;
}) {
  return (
    <div data-slot="dialog-footer" className={cn('flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)} {...props}>
      {children}
      {showCloseButton && <DialogPrimitiveClose render={<Button variant="outline" />}>Close</DialogPrimitiveClose>}
    </div>
  );
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitiveTitle>) {
  return <DialogPrimitiveTitle className={cn('leading-none font-medium', className)} {...props} />;
}

function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitiveDescription>) {
  return (
    <DialogPrimitiveDescription
      className={cn('text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground', className)}
      {...props}
    />
  );
}

export { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogOverlay, DialogTitle, DialogTrigger };
