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
export function logbird(options: LogbirdOptions): MiddlewareHandler<{ Variables: AuditVariables }> & { shutdown: () => Promise<void> } {
  const middleware: MiddlewareHandler<{ Variables: AuditVariables }> = async (c, next) => {
    let autoTrack: AutoTrackOptions<Context> | undefined;
    try {
      autoTrack = options.autoTrack;
    } catch {
      // A throwing option never fails the request: it is reported and the request is not tracked.
      report(options.onError, new LogbirdError('capture_failed'), options.client);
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
        report(options.onError, new LogbirdError('capture_failed'), options.client);
      }
      // Hono throws when no execution context exists on Node.
      let execution: { waitUntil: (promise: Promise<unknown>) => void } | undefined;
      try {
        execution = c.executionCtx;
      } catch {
        /* Node host owns shutdown */
      }
      if (execution)
        execution.waitUntil(
          audit
            .pending()
            .then(() => options.client.flush())
            .catch((error) => report(options.onError, error, options.client)),
        );
    }
  };
  return Object.assign(middleware, { shutdown: () => shutdown(options) });
}
