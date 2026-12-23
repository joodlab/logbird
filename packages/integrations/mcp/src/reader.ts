import {
  type AuditEvent,
  type EventDetail,
  type HistoryHorizon,
  LogbirdError,
  type ReadOptions,
  readAuditEvent,
  readAuditTrail,
  readHistoryHorizon,
  type SearchInput,
  type SearchResponse,
} from '@logbird/sdk/read';
import { insideScope, type ReadScope, sameScope } from './scope';

export interface ReaderOptions {
  endpoint: string;
  /** A `scoped-read` or `read` key. It is used only to mint viewer tokens. */
  readKey: string;
  scope: ReadScope;
  fetch?: typeof fetch;
}
/** A failure that is safe to show to a model: it holds no key, URL or server text. */
export class InvestigationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'InvestigationError';
    this.code = code;
  }
}

const TOKEN_SECONDS = 900;
const RENEW_MS = 60_000;
const TOKEN_RESPONSE_BYTES = 64 * 1024;

/**
 * Reads one scope. Every read uses a viewer token minted for exactly this scope, so Logbird enforces it even when the
 * configured key could read more. When the key cannot grant the scope, nothing is read.
 */
export class ScopedReader {
  readonly scope: ReadScope;
  private readonly options: ReaderOptions;
  private token: { value: string; until: number } | undefined;
  private minting: Promise<string> | undefined;

  constructor(options: ReaderOptions) {
    this.options = options;
    this.scope = options.scope;
  }

  async search(query: SearchInput, signal?: AbortSignal): Promise<SearchResponse> {
    const page = await this.read((reader) => readAuditTrail(reader, query, signal), signal);
    this.check(page.data);
    return page;
  }
  async event(id: string, signal?: AbortSignal): Promise<EventDetail | null> {
    const detail = await this.read((reader) => readAuditEvent(reader, id, signal), signal);
    if (detail) this.check([detail.event, ...detail.parents]);
    return detail;
  }
  horizon(signal?: AbortSignal): Promise<HistoryHorizon> {
    return this.read((reader) => readHistoryHorizon(reader, signal), signal);
  }

  private check(events: readonly AuditEvent[]) {
    if (!events.every((event) => insideScope(event, this.scope)))
      throw new InvestigationError('scope_violation', 'The answer held events outside the configured scope or without its masks. It was discarded.');
  }

  private async read<T>(run: (reader: ReadOptions) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const attempt = async () => run({ endpoint: this.options.endpoint, readKey: await this.currentToken(), fetch: this.options.fetch });
    try {
      return await attempt();
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof LogbirdError) || error.status !== 401) throw error;
      // The token expired early or its key was rolled: mint once more.
      this.token = undefined;
      return attempt();
    }
  }

  private currentToken(): Promise<string> {
    if (this.token && Date.now() < this.token.until) return Promise.resolve(this.token.value);
    this.minting ??= this.mint().finally(() => {
      this.minting = undefined;
    });
    return this.minting;
  }

  private async mint(): Promise<string> {
    const { endpoint, readKey, scope } = this.options;
    const send = this.options.fetch ?? fetch;
    let status: number;
    let body: { token?: unknown; expiresAt?: unknown; scope?: ReadScope } | undefined;
    try {
      const response = await send(`${endpoint}/v1/viewer-tokens`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${readKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, ttlSeconds: TOKEN_SECONDS }),
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      });
      status = response.status;
      const text = await response.text();
      if (status === 201 && text.length <= TOKEN_RESPONSE_BYTES) body = JSON.parse(text);
    } catch {
      throw new InvestigationError('logbird_unreachable', 'Logbird did not answer.');
    }
    if (status === 403) throw new InvestigationError('scope_refused', 'The configured key does not grant the configured scope and masks.');
    if (status === 401) throw new InvestigationError('key_refused', 'Logbird refused the configured key. It may be revoked or expired.');
    if (status !== 201) throw new InvestigationError('token_failed', `Logbird did not grant access (HTTP ${status}).`);
    const until = Date.parse(String(body?.expiresAt)) - RENEW_MS;
    if (typeof body?.token !== 'string' || !body.token.startsWith('lbv1.') || !Number.isFinite(until) || !body.scope || !sameScope(body.scope, scope))
      throw new InvestigationError('token_invalid', 'Logbird granted a scope other than the configured one.');
    this.token = { value: body.token, until };
    return body.token;
  }
}
