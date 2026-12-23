import type { ReadScope, ViewerToken } from './client';

export type { ReadScope, ScopeMask, ViewerToken } from './client';

export interface CreateViewerTokenOptions {
  /** The origin of your Logbird server. */
  endpoint: string;
  /** A `read` or `scoped-read` key. It stays on this server; only the returned token goes to the browser. */
  readKey: string;
  /** Take it from the signed-in session, never from the request body or URL. */
  scope: ReadScope;
  /** 60 to 3600 seconds. Logbird uses 900 when it is left out. */
  ttlSeconds?: number;
  fetch?: typeof fetch;
}

/** Asks Logbird for a viewer token. Call it on your server after checking that the user may see this scope. */
export async function createViewerToken(options: CreateViewerTokenOptions): Promise<ViewerToken> {
  if (typeof window !== 'undefined') throw new Error('createViewerToken needs a read key, which must stay on a server.');
  const send = options.fetch ?? fetch;
  const response = await send(`${options.endpoint.replace(/\/+$/, '')}/v1/viewer-tokens`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${options.readKey}`, 'Content-Type': 'application/json' },
    // An absent ttlSeconds is left out of the JSON.
    body: JSON.stringify({ scope: options.scope, ttlSeconds: options.ttlSeconds }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Logbird refused to create a viewer token (HTTP ${response.status}).`);
  const { token, expiresAt, scope } = (await response.json()) as ViewerToken;
  return { token, expiresAt, scope };
}
