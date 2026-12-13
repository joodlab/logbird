import { useState } from 'react';

export const useLookupRetry = (word: string, refetch: () => Promise<unknown>) => {
  // Another observer (e.g. the palette) can keep a retry running after the reader changes words.
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const retryingLookup = pending.has(word);
  const retry = () => {
    if (retryingLookup) {
      return;
    }
    setPending((current) => new Set(current).add(word));
    void refetch().finally(() => {
      setPending((current) => {
        const next = new Set(current);
        next.delete(word);
        return next;
      });
    });
  };
  return { retryingLookup, retry };
};
