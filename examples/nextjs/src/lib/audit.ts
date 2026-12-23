import { bearerToken, type Session, sessionFor } from '@logbird/example-booking-service';
import { type Audit, captureRequest, createAudit } from '@logbird/sdk/integration';
import { cookies, headers } from 'next/headers';
import { after, type NextRequest } from 'next/server';
import { hotel } from './hotel';

/** Next may stop the process once the response is sent. `after` keeps it until events in memory are delivered. */
function deliverAfterResponse(audit: Audit): void {
  after(async () => {
    await audit.pending();
    // The client has already reported a failure through onError. The response is not affected.
    await hotel()
      .logbird.flush()
      .catch(() => undefined);
  });
}

interface Authenticated<Params> {
  request: NextRequest;
  params: Params;
  session: Session;
  audit: Audit;
}

/**
 * Wraps a Route Handler: signs the caller in, gives the handler its `audit`, and records one `http.<method>` event for
 * each write request, also when it is refused or throws. Return a `Response` from the handler: `redirect()` and
 * `notFound()` work by throwing, so they would be recorded as errors.
 */
export function withAudit<Params>(handler: (context: Authenticated<Params>) => Promise<Response>) {
  return async (request: NextRequest, route: { params: Promise<Params> }): Promise<Response> => {
    const session = sessionFor(bearerToken(request.headers.get('authorization')) ?? request.cookies.get('session')?.value);
    const { audit, finish } = await captureRequest(hotel().capture, { session }, request, {});
    deliverAfterResponse(audit);
    // The path only: a query string can hold a token or personal data.
    const path = request.nextUrl.pathname;
    try {
      const response = session
        ? await handler({ request, params: await route.params, session, audit })
        : Response.json({ error: 'Sign in first' }, { status: 401 });
      finish(() => ({ path, status: response.status }));
      return response;
    } catch (error) {
      finish(() => ({ path, error, threw: true }));
      throw error;
    }
  };
}

export const currentSession = async (): Promise<Session | undefined> => sessionFor((await cookies()).get('session')?.value);

/** The `audit` of a Server Action, which has no `Request` of its own. */
export async function actionAudit(session: Session | undefined): Promise<Audit> {
  const request = new Request('http://server-action', { method: 'POST', headers: new Headers(await headers()) });
  const audit = await createAudit(hotel().capture, { session }, request);
  deliverAfterResponse(audit);
  return audit;
}
