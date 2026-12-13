'use client';

import * as React from 'react';
import {
  Tooltip as TooltipPrimitive,
  TooltipArrow as TooltipPrimitiveArrow,
  TooltipContent as TooltipPrimitiveContent,
  TooltipTrigger as TooltipPrimitiveTrigger,
} from '@ui-sdk/react/tooltip';

import { cn } from '../../lib/utils';
import { useOverlayContainer } from './overlay';

type TooltipDelays = { delay?: number; closeDelay?: number };

const TooltipDelayContext = React.createContext<TooltipDelays>({});

/**
 * Sets the hover delays of the tooltips inside it. The SDK groups tooltips on its own (the next one opens at once
 * while another is open or just closed), so this only shares the delays.
 */
function TooltipProvider({ delay = 0, closeDelay, children }: TooltipDelays & { children?: React.ReactNode }) {
  const delays = React.useMemo(() => ({ delay, closeDelay }), [delay, closeDelay]);
  return <TooltipDelayContext.Provider value={delays}>{children}</TooltipDelayContext.Provider>;
}

function Tooltip({ container, delay, closeDelay, ...props }: React.ComponentProps<typeof TooltipPrimitive>) {
  const shared = React.useContext(TooltipDelayContext);
  const openDelay = delay ?? shared.delay;
  const exitDelay = closeDelay ?? shared.closeDelay;
  return (
    <TooltipPrimitive
      container={useOverlayContainer(container)}
      {...(openDelay === undefined ? {} : { delay: openDelay })}
      {...(exitDelay === undefined ? {} : { closeDelay: exitDelay })}
      {...props}
    />
  );
}

function TooltipTrigger({ ...props }: React.ComponentProps<typeof TooltipPrimitiveTrigger>) {
  return <TooltipPrimitiveTrigger {...props} />;
}

function TooltipContent({
  className,
  side = 'top',
  sideOffset = 4,
  align = 'center',
  alignOffset = 0,
  children,
  ...props
}: Omit<React.ComponentProps<typeof TooltipPrimitiveContent>, 'children'> & {
  children?: React.ReactNode;
}) {
  return (
    <TooltipPrimitiveContent
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      className={cn(
        'z-50 inline-flex w-fit max-w-xs origin-(--transform-origin) items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-xs text-background has-data-[slot=kbd]:pe-1.5 data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-start-2 data-[side=inline-start]:slide-in-from-end-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
        className,
      )}
      {...props}
    >
      {children}
      <TooltipPrimitiveArrow className="z-50 size-2.5 translate-y-[calc(-50%-2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground data-[side=bottom]:top-1 data-[side=inline-end]:top-1/2! data-[side=inline-end]:-start-1 data-[side=inline-end]:-translate-y-1/2 data-[side=inline-start]:top-1/2! data-[side=inline-start]:-end-1 data-[side=inline-start]:-translate-y-1/2 data-[side=left]:top-1/2! data-[side=left]:-right-1 data-[side=left]:-translate-y-1/2 data-[side=right]:top-1/2! data-[side=right]:-left-1 data-[side=right]:-translate-y-1/2 data-[side=top]:-bottom-2.5" />
    </TooltipPrimitiveContent>
  );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
