import type { RenderProp } from '@ui-sdk/react/primitive';
import { renderElement } from '@ui-sdk/react/primitive';

/**
 * A UI SDK part keeps its own `data-slot` over one passed as a prop; only what `render` renders can override it. So
 * when a caller names its own slot (an input group's control, a sidebar's trigger), route it through `render`: onto
 * the caller's render element or function, else onto a plain `tag`. Returns `render` untouched otherwise.
 */
function renderWithSlot<State>(
  tag: string,
  own: string,
  slot: string | undefined,
  render: RenderProp<State> | undefined,
): RenderProp<State> | undefined {
  if (slot === undefined || slot === own) {
    return render;
  }
  return (props, state) =>
    typeof render === 'function'
      ? render({ ...props, 'data-slot': slot }, state)
      : renderElement(tag, { ...props, 'data-slot': slot }, render, state);
}

export { renderWithSlot };
