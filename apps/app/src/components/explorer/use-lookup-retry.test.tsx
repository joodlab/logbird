// @vitest-environment happy-dom
import { createControlledPromise } from '@tanstack/react-router';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useLookupRetry } from './use-lookup-retry';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('keeps retries independent when returning to a word whose lookup is still running (#347)', async () => {
  const a = createControlledPromise<null>();
  const b = createControlledPromise<null>();
  const refetch = vi.fn().mockReturnValueOnce(a).mockReturnValueOnce(b);
  const Harness = ({ word }: { word: string }) => {
    const { retryingLookup, retry } = useLookupRetry(word, refetch);
    return (
      <button aria-disabled={retryingLookup} onClick={retry} type="button">
        Retry
      </button>
    );
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  const show = (word: string) => {
    act(() => root.render(<Harness word={word} />));
    return host.querySelector('button') as HTMLButtonElement;
  };
  try {
    const button = show('a');
    act(() => button.click());
    expect(show('b').getAttribute('aria-disabled')).toBe('false');
    act(() => button.click());
    expect(show('a').getAttribute('aria-disabled')).toBe('true');
    act(() => button.click());
    expect(refetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      b.resolve(null);
      await b;
    });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(show('b').getAttribute('aria-disabled')).toBe('false');
    await act(async () => {
      a.resolve(null);
      await a;
    });
    expect(show('a').getAttribute('aria-disabled')).toBe('false');
  } finally {
    act(() => root.unmount());
  }
});
