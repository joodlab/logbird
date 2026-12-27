import type { ProjectSetup } from '@logbird/contracts';
import { useEffect, useRef } from 'react';
import { toast } from 'sonner';
import { firstEventToast } from '@/lib/onboarding';

/**
 * The first event arriving while the setup panel watches: `onArrive` is called once, with a toast that says the same
 * as the panel's card. Nothing happens when the project already had an event when the panel first saw it.
 */
export function useFirstArrival(data: ProjectSetup | undefined, onArrive: () => void): void {
  const sawEmpty = useRef<boolean | null>(null);
  useEffect(() => {
    if (!data) return;
    if (sawEmpty.current === null) sawEmpty.current = !data.ingest.firstEventAt;
    else if (sawEmpty.current && data.ingest.firstEventAt) {
      sawEmpty.current = false;
      onArrive();
      const arrived = firstEventToast(data.ingest);
      toast.success(arrived.title, { description: arrived.description });
    }
  }, [data, onArrive]);
}
