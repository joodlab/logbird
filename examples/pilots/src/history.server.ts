import { setTimeout as delay } from 'node:timers/promises';
import { answerPilot, type HistoryEvent, historyFromStored, type PilotScenario, type PilotScope, type PilotViewer } from '@logbird/pilots';
import { iterateAuditTrail, LogbirdError, readAuditEvent, readAuditTrail, trailQuery } from '@logbird/sdk/read';

export interface HistoryServerOptions {
  endpoint: string;
  /** A project read key. It stays on this server, as do the tokens minted from it. */
  readKey: string;
  scenario: PilotScenario;
  /** Where the history starts. A read without a start returns only the last 24 hours. */
  from: string;
  /** The signed-in user of the host product, or null. */
  session: (request: Request) => string | null;
  /** That user's current access, checked on every request. Null means they have none. */
  access: (userId: string) => PilotViewer | null;
}

class Refusal extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404,
    readonly code: string,
  ) {
    super(code);
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
function eventIdOf(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new Refusal(404, 'event_not_found');
  }
}
/** `q` for every event the token can see. The scope decides what that is. */
const EVERYTHING = 'timestamp:*';

/**
 * Mints the shortest token for one scope. Logbird then enforces the tenant, record, action and mask limits itself, so a
 * mistake in this handler cannot widen a read. A token can also export, which is why it never leaves the server.
 */
export async function mintScopedToken(endpoint: string, readKey: string, scope: PilotScope): Promise<string> {
  const response = await fetch(`${endpoint}/v1/viewer-tokens`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${readKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: { ...scope, mask: ['ip', 'user_agent', 'actor_email'] }, ttlSeconds: 60 }),
  });
  if (response.status !== 201) throw new Error(`Logbird refused a viewer token (${response.status}).`);
  return ((await response.json()) as { token: string }).token;
}

/**
 * The host product's history routes, for a host where viewing and exporting are separate permissions:
 * `GET /history`, `/history/answer`, `/history/export` and `/history/events/:id`.
 * An unreachable Logbird is an error here, never an empty history.
 */
export function createHistoryHandler(options: HistoryServerOptions): (request: Request) => Promise<Response> {
  const { endpoint, readKey, scenario, from } = options;

  function authorize(request: Request): PilotViewer {
    const userId = options.session(request);
    if (!userId) throw new Refusal(401, 'sign_in_required');
    const viewer = options.access(userId);
    if (!viewer) throw new Refusal(403, 'no_history_access');
    return viewer;
  }

  async function list(url: URL, reader: { endpoint: string; readKey: string }) {
    let query: ReturnType<typeof trailQuery>;
    try {
      const limit = url.searchParams.get('limit');
      query = trailQuery({
        q: url.searchParams.get('q') || EVERYTHING,
        range: { from },
        order: 'asc',
        cursor: url.searchParams.get('cursor') ?? undefined,
        ...(limit && { limit: Number(limit) }),
      });
    } catch {
      throw new Refusal(400, 'invalid_history_query');
    }
    const page = await readAuditTrail(reader, query).catch((error: unknown) => {
      // Includes a cursor that was issued under another scope.
      if (error instanceof LogbirdError && error.status === 422) throw new Refusal(400, 'invalid_history_query');
      throw error;
    });
    return json({ events: page.data.map(historyFromStored), nextCursor: page.nextCursor });
  }

  async function detail(id: string, reader: { endpoint: string; readKey: string }) {
    const found = await readAuditEvent(reader, id);
    if (!found) throw new Refusal(404, 'event_not_found');
    return json({ event: historyFromStored(found.event), causes: found.parents.map(historyFromStored), operationSize: found.operationSize });
  }

  async function answer(viewer: PilotViewer, reader: { endpoint: string; readKey: string }) {
    if (viewer.scope.tenantId !== scenario.focusTenant) throw new Refusal(404, 'question_not_found');
    const events: HistoryEvent[] = [];
    for await (const event of iterateAuditTrail(reader, { q: EVERYTHING, range: { from }, order: 'asc' })) events.push(historyFromStored(event));
    return json(answerPilot(scenario, events));
  }

  /** Buffers the file so that a broken Logbird stream becomes an error instead of a short download. */
  async function download(reader: { endpoint: string; readKey: string }) {
    const start = () =>
      fetch(`${endpoint}/v1/export?${new URLSearchParams({ format: 'jsonl', q: EVERYTHING, from })}`, {
        headers: { Authorization: `Bearer ${reader.readKey}` },
      });
    let response = await start();
    // Logbird runs one export at a time for a key, and frees the place shortly after the last byte of the one before.
    for (let attempt = 1; response.status === 429 && attempt <= 5; attempt++) {
      await delay(attempt * 200);
      response = await start();
    }
    if (!response.ok) throw new Error(`Logbird refused the export (${response.status}).`);
    const lines = (await response.text()).split('\n').filter(Boolean);
    const body = lines.map((line) => `${JSON.stringify(historyFromStored(JSON.parse(line)))}\n`).join('');
    return new Response(body, {
      headers: {
        'Cache-Control': 'no-store',
        'Content-Type': 'application/x-ndjson',
        'Content-Disposition': `attachment; filename="${scenario.id}-history.jsonl"`,
      },
    });
  }

  return async (request) => {
    try {
      const url = new URL(request.url);
      const viewer = authorize(request);
      const [, root, page, id, ...rest] = url.pathname.split('/');
      if (request.method !== 'GET' || root !== 'history' || rest.length) throw new Refusal(404, 'not_found');
      if (page === 'export' && !viewer.canExport) throw new Refusal(403, 'export_not_allowed');
      const token = await mintScopedToken(endpoint, readKey, viewer.scope);
      const reader = { endpoint, readKey: token };
      if (page === undefined) return await list(url, reader);
      if (page === 'answer' && id === undefined) return await answer(viewer, reader);
      if (page === 'export' && id === undefined) return await download(reader);
      if (page === 'events' && id) return await detail(eventIdOf(id), reader);
      throw new Refusal(404, 'not_found');
    } catch (error) {
      if (error instanceof Refusal) return json({ error: error.code }, error.status);
      return json({ error: 'history_unavailable' }, 503);
    }
  };
}
