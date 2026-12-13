import type * as React from 'react';
import { Separator as SeparatorPrimitive } from '@ui-sdk/react/separator';

import { renderWithSlot } from '../../lib/part-slot';
import { cn } from '../../lib/utils';

function Separator({
  className,
  orientation = 'horizontal',
  render,
  'data-slot': slot,
  ...props
}: React.ComponentProps<typeof SeparatorPrimitive> & {
  /** Names the slot, for wrappers like a sidebar separator. Defaults to "separator". */
  'data-slot'?: string;
}) {
  return (
    <SeparatorPrimitive
      data-slot="separator"
      orientation={orientation}
      render={renderWithSlot('div', 'separator', slot, render)}
      className={cn('shrink-0 bg-border data-horizontal:h-px data-horizontal:w-full data-vertical:w-px data-vertical:self-stretch', className)}
      {...props}
    />
  );
}

export { Separator };
