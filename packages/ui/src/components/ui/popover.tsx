'use client';

import * as React from 'react';
import {
  Popover as PopoverPrimitive,
  PopoverContent as PopoverPrimitiveContent,
  PopoverDescription as PopoverPrimitiveDescription,
  PopoverTitle as PopoverPrimitiveTitle,
  PopoverTrigger as PopoverPrimitiveTrigger,
} from '@ui-sdk/react/popover';

import { cn } from '../../lib/utils';
import { toSdkFocus, useOverlayContainer, type OverlayFocusTarget } from './overlay';

function Popover({ container, ...props }: React.ComponentProps<typeof PopoverPrimitive>) {
  return <PopoverPrimitive container={useOverlayContainer(container)} {...props} />;
}

function PopoverTrigger({ ...props }: React.ComponentProps<typeof PopoverPrimitiveTrigger>) {
  return <PopoverPrimitiveTrigger {...props} />;
}

function PopoverContent({
  className,
  align = 'center',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 4,
  initialFocus,
  finalFocus,
  ...props
}: Omit<React.ComponentProps<typeof PopoverPrimitiveContent>, 'initialFocus' | 'finalFocus'> & {
  /** Where focus goes on open: a ref, an element, a selector, `false` to leave it, or a function returning one. */
  initialFocus?: OverlayFocusTarget;
  /** Where focus goes on close: a ref, an element, a selector, `false` to leave it, or a function returning one. */
  finalFocus?: OverlayFocusTarget;
}) {
  return (
    <PopoverPrimitiveContent
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      className={cn(
        'z-50 flex w-72 origin-(--transform-origin) flex-col gap-4 rounded-md bg-popover p-4 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-start-2 data-[side=inline-start]:slide-in-from-end-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
        className,
      )}
      finalFocus={toSdkFocus(finalFocus)}
      initialFocus={toSdkFocus(initialFocus)}
      {...props}
    />
  );
}

function PopoverHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="popover-header" className={cn('flex flex-col gap-1 text-sm', className)} {...props} />;
}

function PopoverTitle({ className, ...props }: React.ComponentProps<typeof PopoverPrimitiveTitle>) {
  return <PopoverPrimitiveTitle className={cn('font-medium', className)} {...props} />;
}

function PopoverDescription({ className, ...props }: React.ComponentProps<typeof PopoverPrimitiveDescription>) {
  return <PopoverPrimitiveDescription className={cn('text-muted-foreground', className)} {...props} />;
}

export { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger };
