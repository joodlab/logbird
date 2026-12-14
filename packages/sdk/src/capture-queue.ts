import { LogbirdError } from './errors';
import type { EventInput } from './index';
import type { LogbirdWarning } from './party-warnings';

interface CaptureQueue {
  defer(identity: EventInput, prepare: () => Promise<EventInput>, onFailure: (error: LogbirdError) => void): Promise<void> | undefined;
  notify(callback: ((error: LogbirdError) => void) | undefined, error: unknown): void;
  refuse(identity: EventInput): void;
  /** Absent on a client from an older SDK copy. */
  warn?(warning: LogbirdWarning): void;
  /**
   * Settles when a disabled client has shut down. Nothing it holds is delivered, so a carrier resolver that never
   * settles no longer keeps `audit.pending()` waiting. Absent on a client from an older SDK copy.
   */
  released?: Promise<void>;
}

// The client and its adapter can resolve the same SDK version from different installed copies.
const captureQueue = Symbol.for('@logbird/sdk/capture-queue/v1');

export function attachCaptureQueue(client: object, queue: CaptureQueue) {
  Object.defineProperty(client, captureQueue, { value: queue });
}

export function getCaptureQueue(client: object): CaptureQueue {
  const queue = Reflect.get(client, captureQueue) as CaptureQueue | undefined;
  if (!queue) throw new LogbirdError('capture_incompatible_client');
  return queue;
}
