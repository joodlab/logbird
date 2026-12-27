import type { IncomingMessage, ServerResponse } from 'node:http';
import { bearerToken, type Hotel, type RequestContext, type Session, sessionFor } from '@logbird/example-booking-service';
import { type Audit, captureRequest } from '@logbird/sdk/integration';
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
  type NestMiddleware,
  UnauthorizedException,
} from '@nestjs/common';

export const HOTEL = Symbol('hotel');

/** The parts of an Express or Fastify request used here. */
interface AuditedRequest extends IncomingMessage {
  originalUrl?: string;
  audited?: RequestContext & { audit: Audit };
}

/**
 * Gives every request its `audit`, and records one `http.<method>` event for each write request once it has ended.
 * Middleware runs before guards, so requests that a guard refuses are recorded too.
 */
@Injectable()
export class AuditMiddleware implements NestMiddleware {
  constructor(@Inject(HOTEL) private readonly hotel: Hotel) {}

  async use(request: AuditedRequest, response: ServerResponse, next: () => void) {
    // The path only: a query string can hold a token or personal data.
    const path = (request.originalUrl ?? request.url ?? '/').split('?', 1)[0] as string;
    const headers = new Headers(Object.entries(request.headers).map(([name, value]): [string, string] => [name, String(value)]));
    // The guard fills in the session. The resolvers read it when an event is recorded, which is later.
    const context: RequestContext = {};
    const { audit, finish } = await captureRequest(
      this.hotel.capture,
      context,
      new Request(new URL(path, 'http://nest'), { method: request.method, headers }),
      {},
    );
    request.audited = Object.assign(context, { audit });
    response.once('close', () => finish(() => (response.writableFinished ? { path, status: response.statusCode } : { path, incomplete: true })));
    next();
  }
}

function audited(context: ExecutionContext) {
  const { audited: value } = context.switchToHttp().getRequest<AuditedRequest>();
  if (!value) throw new Error('AuditMiddleware does not cover this route');
  return value;
}

/** Replace the lookup with your own. The session it finds is also who the events are attributed to. */
@Injectable()
export class SessionGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuditedRequest>();
    const session = sessionFor(bearerToken(request.headers.authorization));
    if (!session) throw new UnauthorizedException('Sign in first');
    audited(context).session = session;
    return true;
  }
}

/** `@CurrentAudit() audit: Audit` */
export const CurrentAudit = createParamDecorator((_: unknown, context: ExecutionContext): Audit => audited(context).audit);

/** `@CurrentSession() session: Session`. Throws on a route without `SessionGuard`, so a tenant is never missing silently. */
export const CurrentSession = createParamDecorator((_: unknown, context: ExecutionContext): Session => {
  const { session } = audited(context);
  if (!session) throw new UnauthorizedException('Sign in first');
  return session;
});
