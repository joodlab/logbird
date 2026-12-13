'use client';

import * as React from 'react';

/**
 * Where an overlay moves focus when it opens or closes. Keeps the shapes callers already pass (a ref, `true` for the
 * default, `false` for "leave focus alone", or a function returning an element or `true`) and also takes what
 * `@ui-sdk/react` accepts directly: a keyword or CSS selector, or an element.
 */
type OverlayFocusTarget =
  | boolean
  | string
  | HTMLElement
  | React.RefObject<HTMLElement | null>
  | (() => HTMLElement | boolean | null | undefined | void);

/** The subset of the SDK's `initialFocus` / `finalFocus` values this adapter produces. */
type SdkFocusTarget = string | HTMLElement | (() => HTMLElement | undefined);

function isElement(value: unknown): value is HTMLElement {
  return typeof HTMLElement !== 'undefined' && value instanceof HTMLElement;
}

/**
 * Converts an `OverlayFocusTarget` to the SDK's focus option. `undefined` or `true` keep the SDK default; `false`
 * becomes `"none"`. Refs and functions are read when the overlay opens or closes; a function or ref that yields no
 * element falls back to the SDK default (the trigger on close, the content on open).
 */
function toSdkFocus(target: OverlayFocusTarget | undefined): SdkFocusTarget | undefined {
  if (target === undefined || target === true) return undefined;
  if (target === false) return 'none';
  if (typeof target === 'string' || isElement(target)) return target;
  if (typeof target === 'function') {
    return () => {
      const element = target();
      return isElement(element) ? element : undefined;
    };
  }
  return () => target.current ?? undefined;
}

/**
 * The first tabbable element in document order, as a selector: what Base UI focused when an alert dialog opened.
 * The SDK's alert dialog prefers its first Close part (Cancel), which would skip a confirmation field above it.
 */
const FIRST_TABBABLE = [
  "input:not([type='hidden']):not([disabled]):not([tabindex='-1'])",
  "select:not([disabled]):not([tabindex='-1'])",
  "textarea:not([disabled]):not([tabindex='-1'])",
  "button:not([disabled]):not([tabindex='-1'])",
  "a[href]:not([tabindex='-1'])",
  "[contenteditable='true']:not([tabindex='-1'])",
  "[tabindex]:not([tabindex='-1'])",
].join(', ');

const subscribe = () => () => {};

/**
 * Where overlays render: the caller's `container`, or `document.body` on the client, like the Base UI portals these
 * components replaced. Rendering in place would put open content among its parent's children, where rules such as
 * `space-y-*`, `divide-y` or `*:` would style it. On the server (and during hydration) it is `null`: in place.
 */
function useOverlayContainer(container: Element | DocumentFragment | null | undefined): Element | DocumentFragment | null | undefined {
  const body = React.useSyncExternalStore(
    subscribe,
    () => document.body,
    () => null,
  );
  return container === undefined ? body : container;
}

export { FIRST_TABBABLE, toSdkFocus, useOverlayContainer, type OverlayFocusTarget };
