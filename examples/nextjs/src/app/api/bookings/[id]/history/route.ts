import { withAudit } from '../../../../../lib/audit';
import { hotel } from '../../../../../lib/hotel';

/** The read key stays on the server, and the tenant comes from the session. The browser chooses only the id and page. */
export const GET = withAudit<{ id: string }>(async ({ request, params, session }) => {
  try {
    return Response.json(await hotel().history(session, params.id, request.nextUrl.searchParams.get('cursor') ?? undefined));
  } catch {
    return Response.json({ error: 'The history is unavailable. Try again.' }, { status: 502 });
  }
});
