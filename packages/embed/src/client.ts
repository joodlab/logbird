import type { AuditEvent, EventDetail, HistoryHorizon, SearchQuery, SearchResponse } from '@logbird/sdk/read';
import { isDetail, isHorizon, isPage } from './validate';

export type ScopeMask = 'ip' | 'user_agent' | 'actor_email';
/** What a viewer token may read. Logbird enforces it on every read; the browser cannot widen it. */
export interface ReadScope {
  tenantId: string;
  target?: { type: string; id: string };
  actionPrefixes?: string[];
  mask?: ScopeMask[];
}
/** The answer of `POST /v1/viewer-tokens`, passed on unchanged by your backend. */
export interface ViewerToken {
  token: string;
  expiresAt: string;
  scope: ReadScope;
}
export type GetViewerToken = () => Promise<ViewerToken>;

export type ViewerErrorCode =
  | 'token_unavailable'
  | 'token_invalid'
  | 'scope_changed'
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'query_invalid'
  | 'response_invalid'
  | 'unavailable';

const MESSAGES: Record<ViewerErrorCode, string> = {
  token_unavailable: 'The viewer token request failed',
  token_invalid: 'getToken must return a Logbird viewer token with its expiresAt and scope',
  scope_changed: 'The viewer token has another scope; create a new client for it',
  unauthorized: 'Logbird refused the viewer token',
  forbidden: 'This page may not read this history',
  rate_limited: 'Too many Logbird reads',
  query_invalid: 'Logbird refused the history query',
  response_invalid: 'Logbird sent an unexpected answer',
  unavailable: 'Logbird could not be reached',
};

/** A failed read. Its message never holds a token, a URL or server text. */
export class ViewerError extends Error {
  readonly code: ViewerErrorCode;
  constructor(code: ViewerErrorCode, options?: ErrorOptions) {
    super(MESSAGES[code], options);
    this.name = 'ViewerError';
    this.code = code;
  }
}

export type ViewerSearch = Partial<Omit<SearchQuery, 'lang'>>;
/** Event detail without the original document, which the history kit never shows. */
export type ViewerEventDetail = Omit<EventDetail, 'payload'>;

export interface ViewerClient {
  search(query: ViewerSearch, signal?: AbortSignal): Promise<SearchResponse>;
  /** Null when the event does not exist or is outside the token's scope: Logbird does not tell these apart. */
  event(id: string, signal?: AbortSignal): Promise<ViewerEventDetail | null>;
  horizon(signal?: AbortSignal): Promise<HistoryHorizon>;
  /** The scope of the token in use, or null before the first read. */
  scope(): ReadScope | null;
}

export interface ViewerClientOptions {
  /** The public origin of your Logbird server, for example `https://audit.example.com`. */
  endpoint: string;
  /** Asks your own backend for a viewer token. Called before the first read and again when the token runs out. */
  getToken: GetViewerToken;
  fetch?: typeof fetch;
}

const REFRESH_BEFORE_MS = 30_000;
const TIMEOUT_MS = 30_000;

/** The same scope whatever the order of its keys and lists. */
function scopeKey(scope: ReadScope): string {
  return JSON.stringify([
    scope.tenantId,
    scope.target ? [scope.target.type, scope.target.id] : null,
    [...(scope.actionPrefixes ?? [])].sort(),
    [...(scope.mask ?? [])].sort(),
  ]);
}

function readToken(value: unknown): ViewerToken {
  const given = value as Partial<ViewerToken> | null;
  if (
    typeof given?.token !== 'string' ||
    // A read key (`lb_read_…`) must never reach a browser, so nothing but a viewer token is ever sent.
    !/^lbv1\.[\w-]+\.[\w-]+$/.test(given.token) ||
    typeof given.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(given.expiresAt)) ||
    typeof given.scope?.tenantId !== 'string'
  )
    throw new ViewerError('token_invalid');
  return { token: given.token, expiresAt: given.expiresAt, scope: given.scope };
}

function baseUrl(endpoint: string): string {
  const url = new URL(endpoint);
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new TypeError('The Logbird endpoint must use https.');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** Runs `work` with a signal that ends with the caller's signal or after 30 seconds, whichever comes first. */
async function bounded<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = setTimeout(stop, TIMEOUT_MS);
  signal?.addEventListener('abort', stop, { once: true });
  // getToken takes no signal, so the wait itself ends too.
  const ended = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new ViewerError('unavailable')), { once: true });
  });
  try {
    return await Promise.race([work(controller.signal), ended]);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

function failure(status: number): ViewerError {
  if (status === 401) return new ViewerError('unauthorized');
  if (status === 403) return new ViewerError('forbidden');
  if (status === 429) return new ViewerError('rate_limited');
  if (status === 422) return new ViewerError('query_invalid');
  return new ViewerError('unavailable');
}

/**
 * Reads one scope of Logbird from a browser with short-lived viewer tokens. The token is kept in memory only. A client
 * belongs to one scope: when the signed-in user or tenant changes, create a new client.
 */
export function createViewerClient(options: ViewerClientOptions): ViewerClient {
  const base = baseUrl(options.endpoint);
  const send = options.fetch ?? ((input, init) => fetch(input, init));
  const { getToken } = options;
  let current: { value: ViewerToken; refreshAt: number } | undefined;
  let pending: Promise<ViewerToken> | undefined;
  let pinned: ReadScope | undefined;

  async function renew(): Promise<ViewerToken> {
    let answer: unknown;
    try {
      answer = await getToken();
    } catch (cause) {
      throw cause instanceof ViewerError ? cause : new ViewerError('token_unavailable', { cause });
    }
    const value = readToken(answer);
    if (pinned && scopeKey(pinned) !== scopeKey(value.scope)) throw new ViewerError('scope_changed');
    pinned ??= value.scope;
    const refreshAt = Date.parse(value.expiresAt) - REFRESH_BEFORE_MS;
    // With a wrong device clock a new token can look expired already: use it until Logbird refuses it.
    current = { value, refreshAt: refreshAt > Date.now() ? refreshAt : Number.POSITIVE_INFINITY };
    return value;
  }
  function token(): Promise<ViewerToken> {
    if (current && Date.now() < current.refreshAt) return Promise.resolve(current.value);
    pending ??= renew().finally(() => {
      pending = undefined;
    });
    return pending;
  }

  function get<T>(path: string, signal: AbortSignal | undefined, accept: (body: unknown) => T, missing?: T): Promise<T> {
    return bounded(signal, async (limit) => {
      for (let attempt = 0; ; attempt++) {
        const used = (await token()).token;
        let response: Response;
        try {
          response = await send(`${base}${path}`, {
            headers: { Authorization: `Bearer ${used}` },
            cache: 'no-store',
            credentials: 'omit',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
            signal: limit,
          });
        } catch (cause) {
          throw new ViewerError('unavailable', { cause });
        }
        if (response.status === 401) {
          // Another read may have renewed it already: drop only the token that was refused.
          if (current?.value.token === used) current = undefined;
          if (attempt === 0) continue;
        }
        if (response.status === 404 && missing !== undefined) return missing;
        if (!response.ok) throw failure(response.status);
        let body: unknown;
        try {
          body = await response.json();
        } catch (cause) {
          throw new ViewerError('response_invalid', { cause });
        }
        return accept(body);
      }
    });
  }

  return {
    search(query, signal) {
      const params = new URLSearchParams();
      for (const field of ['q', 'from', 'to', 'limit', 'cursor', 'order'] as const) {
        const value = query[field];
        if (value !== undefined) params.set(field, String(value));
      }
      return get(`/v1/events?${params}`, signal, (body) => {
        if (!isPage(body)) throw new ViewerError('response_invalid');
        return body;
      });
    },
    event(id, signal) {
      // "." and ".." have no spelling as a URL path segment.
      if (!id.trim() || id === '.' || id === '..') return Promise.reject(new ViewerError('query_invalid'));
      return get<ViewerEventDetail | null>(
        `/v1/events/${encodeURIComponent(id)}`,
        signal,
        (body) => {
          if (!isDetail(body) || body.event.id !== id) throw new ViewerError('response_invalid');
          const { payload: _payload, ...detail } = body;
          return detail;
        },
        null,
      );
    },
    horizon: (signal) =>
      get('/v1/project', signal, (body) => {
        if (!isHorizon(body)) throw new ViewerError('response_invalid');
        return body;
      }),
    scope: () => pinned ?? null,
  };
}

/** A `getToken` that POSTs to your own backend, with the page's session cookie when it is on the same origin. */
export function tokenFromUrl(url: string, init: RequestInit = {}): GetViewerToken {
  return async () => {
    const response = await fetch(url, { method: 'POST', credentials: 'same-origin', cache: 'no-store', ...init });
    if (response.status === 401 || response.status === 403) throw new ViewerError('unauthorized');
    if (!response.ok) throw new ViewerError('token_unavailable');
    return (await response.json()) as ViewerToken;
  };
}

export type { AuditEvent };
