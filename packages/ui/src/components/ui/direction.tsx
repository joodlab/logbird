'use client';

import * as React from 'react';

/** The reading direction of the text inside a `DirectionProvider`. */
type TextDirection = 'ltr' | 'rtl';

interface DirectionProviderProps {
  children?: React.ReactNode;
  /** The reading direction of the text. Defaults to `"ltr"`. */
  direction?: TextDirection;
}

const DirectionContext = React.createContext<TextDirection>('ltr');

/**
 * Shares a reading direction with `useDirection`. UI SDK parts follow the computed CSS direction of their element, so
 * set `dir` on the element (or the document) to flip them; this provider is for components that read it in React.
 */
function DirectionProvider({ children, direction = 'ltr' }: DirectionProviderProps) {
  return <DirectionContext.Provider value={direction}>{children}</DirectionContext.Provider>;
}

/** The reading direction of the nearest `DirectionProvider`, `"ltr"` without one. */
function useDirection(): TextDirection {
  return React.useContext(DirectionContext);
}

export { DirectionProvider, useDirection };
export type { DirectionProviderProps, TextDirection };
