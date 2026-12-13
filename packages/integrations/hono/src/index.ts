import { LogbirdError } from '@logbird/sdk';
import { type Audit, type AutoTrackOptions, type CaptureOptions, captureRequest, report, shutdown } from '@logbird/sdk/integration';
import type { Context, MiddlewareHandler } from 'hono';

export type { Audit, AuditScope, AutoTrackOptions } from '@logbird/sdk/integration';
export interface AuditVariables {
  audit: Audit;
}
export interface LogbirdOptions extends CaptureOptions<Context> {
  /**
   * One `http.<method>` event per tracked request, sent after the handler, with `metadata` `{ path, status?, durationMs,
   * events, error? }`: `events` counts the request's own `audit()` calls, `error` summarizes what the handler threw
   * (`name`, and `code`/`status` when they are identifiers; never the stack, the message only with
   * `includeErrorMessage`). `status` is left out when an exception escaped Hono's error handling, since the final status
   * is then decided outside this middleware.
   */
  autoTrack?: AutoTrackOptions<Context>;
}
/**
 * Reports a capture problem without throwing. `onError` and `client` may be application getters: one that throws must
 * not fail the request, replace what the handler threw, or reject the promise handed to `waitUntil`.
 */
function reportSafely(options: LogbirdOptions, error: unknown): void {
  let onError: LogbirdOptions['onError'];
  let client: LogbirdOptions['client'] | undefined;
  try {
    onError = options.onError;
  } catch {
    // Reported through the client alone.
  }
  try {
    client = options.client;
  } catch {
    // Reported through onError alone.
  }
  try {
    report(onError, error, client);
  } catch {
    // An incompatible client leaves no route to report through.
  }
}
export function logbird(options: LogbirdOptions): MiddlewareHandler<{ Variables: AuditVariables }> & { shutdown: () => Promise<void> } {
  const middleware: MiddlewareHandler<{ Variables: AuditVariables }> = async (c, next) => {
    let autoTrack: AutoTrackOptions<Context> | undefined;
    try {
      autoTrack = options.autoTrack;
    } catch {
      // A throwing option never fails the request: it is reported and the request is not tracked.
      reportSafely(options, new LogbirdError('capture_failed'));
    }
    const { audit, finish } = await captureRequest(options, c, c.req.raw, autoTrack);
    c.set('audit', audit);
    let escaped: { error: unknown } | undefined;
    try {
      await next();
    } catch (error) {
      // Hono's compose hands only Error instances to onError; anything else escapes here. Observe it, re-throw unchanged.
      escaped = { error };
      throw error;
    } finally {
      try {
        // Runs only for a tracked request, so an untracked one never touches c.res.
        finish(() => {
          if (escaped) return { path: c.req.path, error: escaped.error, threw: true };
          // A handler that returned no response leaves the context unfinalized; Hono then answers 500 outside this
          // middleware. Its c.res would be a placeholder, so record a failure without a status instead.
          if (!c.finalized) return { path: c.req.path, incomplete: true };
          return { path: c.req.path, status: c.res.status, error: c.error, threw: c.error !== undefined };
        });
      } catch {
        reportSafely(options, new LogbirdError('capture_failed'));
      }
      // Hono throws when no execution context exists on Node.
      let execution: { waitUntil: (promise: Promise<unknown>) => void } | undefined;
      try {
        execution = c.executionCtx;
      } catch {
        /* Node host owns shutdown */
      }
      if (execution) {
        const delivery = audit
          .pending()
          .then(() => options.client.flush())
          .catch((error) => reportSafely(options, error));
        try {
          execution.waitUntil(delivery);
        } catch (error) {
          // A host whose waitUntil refuses the promise still answers the request; delivery continues unawaited.
          reportSafely(options, error);
        }
      }
    }
  };
  return Object.assign(middleware, { shutdown: () => shutdown(options) });
}
