import { LogbirdError } from '@logbird/sdk';
import { type Audit, type AutoTrackOptions, type CaptureOptions, captureRequest, report, shutdown } from '@logbird/sdk/integration';
import type { Context, MiddlewareHandler } from 'hono';

export type { Audit, AuditScope, AutoTrackOptions } from '@logbird/sdk/integration';
export interface AuditVariables {
  audit: Audit;
}
export interface LogbirdOptions extends CaptureOptions<Context> {
  /**
   * One `http.<method>` event per tracked request, sent after the handler, with `metadata` `{ path, status, durationMs,
   * events, error? }`: `events` counts the request's own `audit()` calls, `error` summarizes what the handler threw
   * (`name`, and `code`/`status` when it has them; never the stack, the message only with `includeErrorMessage`).
   */
  autoTrack?: AutoTrackOptions<Context>;
}
export function logbird(options: LogbirdOptions): MiddlewareHandler<{ Variables: AuditVariables }> & { shutdown: () => Promise<void> } {
  const middleware: MiddlewareHandler<{ Variables: AuditVariables }> = async (c, next) => {
    const { audit, finish } = await captureRequest(options, c, c.req.raw, options.autoTrack);
    c.set('audit', audit);
    try {
      await next();
    } finally {
      // Hono's compose catches the handler's error and sets c.error; c.res is then the error response.
      try {
        finish({ status: c.res.status, path: c.req.path, error: c.error });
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
