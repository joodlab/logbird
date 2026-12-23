import type { AuditEvent } from '@logbird/sdk/read';

/**
 * Where links may point. Every host comes from this configuration, never from an event. Nothing is sent to these
 * systems: a link is text until someone opens it.
 */
export type Destination =
  /** `traceSource` is the name or id of the trace source. */
  | { type: 'clickstack'; url: string; traceSource: string; name?: string }
  | { type: 'grafana'; url: string; tempoUid: string; orgId?: number; name?: string }
  /** `project` is needed for links to an error. `url` defaults to https://sentry.io. */
  | { type: 'sentry'; organization: string; project?: string; url?: string; name?: string }
  /** `url` is your Datadog site and defaults to https://app.datadoghq.com. */
  | { type: 'datadog'; url?: string; name?: string }
  /** `repository` is `owner/name`. `url` defaults to https://github.com. */
  | { type: 'github'; repository: string; url?: string; name?: string }
  /** Any other tool, such as an OpenTelemetry trace UI: `https://jaeger.example.com/trace/{traceId}`. */
  | { type: 'template'; name: string; trace?: string; error?: string; commit?: string; release?: string };

export type LinkKind = 'trace' | 'error' | 'commit' | 'release';
export interface DeepLink {
  kind: LinkKind;
  destination: string;
  url: string;
}
export type Links = (event: AuditEvent) => DeepLink[];

interface Ids {
  trace?: string;
  error?: string;
  commit?: string;
  release?: string;
  /** Epoch milliseconds, for tools that search a time window. */
  at: number;
}
type Build = Partial<Record<LinkKind, (id: string, at: number) => string>>;

/** Producers write these ids, so each must have its exact shape before it goes into a link. */
const SHAPES: Record<LinkKind, RegExp> = {
  trace: /^(?!0{32})[\da-f]{32}$/,
  error: /^[\da-f]{32}$/,
  commit: /^[\da-f]{40}(?:[\da-f]{24})?$/,
  release: /^(?!\.{1,2}$)[\w.@+-]{1,128}$/,
};
const PLACEHOLDERS: Record<LinkKind, string> = { trace: '{traceId}', error: '{errorId}', commit: '{commit}', release: '{release}' };
const HOUR = 3_600_000;

const refuse = (message: string): never => {
  throw new TypeError(`Links: ${message}`);
};
/** An absolute https URL (http only on this machine) without credentials, as the start of a link. */
function base(value: string): string {
  if (!URL.canParse(value)) return refuse('a destination `url` is not an absolute URL.');
  const url = new URL(value);
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) return refuse('a destination `url` must use https.');
  if (url.username || url.password || url.search || url.hash) return refuse('a destination `url` must hold only a host and a path.');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}
function segment(field: string, value: string): string {
  if (typeof value !== 'string' || !/^(?!\.{1,2}$)[\w.-]{1,128}$/.test(value)) return refuse(`\`${field}\` is missing or not a plain name.`);
  return value;
}
function template(kind: LinkKind, value: string): (id: string) => string {
  const placeholder = PLACEHOLDERS[kind];
  const parts = value.split(placeholder);
  if (parts.length !== 2 || /[{}]/.test(parts.join('')))
    return refuse(`the \`${kind}\` template must hold ${placeholder} once and no other placeholder.`);
  // The host must be complete before the placeholder, so an id can never choose where a link goes.
  if (!/^https?:\/\/[^/?#]+\//.test(parts[0] ?? '')) return refuse(`the \`${kind}\` template must put ${placeholder} after the host.`);
  base(new URL(parts[0] as string).origin);
  if (new URL(parts[0] as string).username) return refuse('a template must not hold credentials.');
  return (id) => `${parts[0]}${encodeURIComponent(id)}${parts[1]}`;
}

function builder(destination: Destination): Build {
  switch (destination.type) {
    case 'clickstack': {
      const url = base(destination.url);
      const source = destination.traceSource || refuse('`traceSource` is missing.');
      return {
        trace: (traceId, at) => `${url}/search?${new URLSearchParams({ source, traceId, from: String(at - HOUR), to: String(at + HOUR) })}`,
      };
    }
    case 'grafana': {
      const url = base(destination.url);
      const uid = segment('tempoUid', destination.tempoUid);
      const orgId = String(destination.orgId ?? 1);
      return {
        trace: (traceId, at) => {
          const datasource = { type: 'tempo', uid };
          const pane = {
            datasource: uid,
            queries: [{ refId: 'A', datasource, queryType: 'traceql', query: traceId }],
            range: { from: String(at - HOUR), to: String(at + HOUR) },
          };
          return `${url}/explore?${new URLSearchParams({ schemaVersion: '1', panes: JSON.stringify({ trace: pane }), orgId })}`;
        },
      };
    }
    case 'sentry': {
      const url = `${base(destination.url ?? 'https://sentry.io')}/organizations/${segment('organization', destination.organization)}`;
      const project = destination.project === undefined ? undefined : segment('project', destination.project);
      return {
        trace: (id) => `${url}/traces/trace/${id}/`,
        ...(project === undefined ? {} : { error: (id: string) => `${url}/projects/${project}/events/${id}/` }),
        release: (id) => `${url}/releases/${encodeURIComponent(id)}/`,
      };
    }
    case 'datadog': {
      const url = base(destination.url ?? 'https://app.datadoghq.com');
      return { trace: (id) => `${url}/apm/trace/${id}` };
    }
    case 'github': {
      const [owner, name, ...rest] = String(destination.repository).split('/');
      if (rest.length) return refuse('`repository` must be `owner/name`.');
      const url = `${base(destination.url ?? 'https://github.com')}/${segment('repository', owner ?? '')}/${segment('repository', name ?? '')}`;
      return { commit: (id) => `${url}/commit/${id}`, release: (id) => `${url}/releases/tag/${encodeURIComponent(id)}` };
    }
    case 'template': {
      const kinds = (Object.keys(PLACEHOLDERS) as LinkKind[]).filter((kind) => destination[kind] !== undefined);
      if (!destination.name || !kinds.length) return refuse('a template destination needs a `name` and at least one template.');
      return Object.fromEntries(kinds.map((kind) => [kind, template(kind, destination[kind] as string)]));
    }
    default:
      return refuse('unknown destination `type`.');
  }
}

const LABELS = { clickstack: 'ClickStack', grafana: 'Grafana', sentry: 'Sentry', datadog: 'Datadog', github: 'GitHub', template: '' };

/**
 * Links from an event to the trace, error, commit and release it names. Without destinations there are none. A link
 * says only that the event names this id: the other system may have sampled out, expired or never received it.
 *
 * It reads `context.traceId`, `metadata.error.eventId`, `metadata.deployment.commit` and `metadata.deployment.release`.
 * Throws a TypeError for a destination it cannot use.
 */
export function createLinks(destinations: readonly Destination[]): Links {
  const configured = destinations.map((destination) => ({
    name: (destination.name ?? LABELS[destination.type]).slice(0, 64),
    build: builder(destination),
  }));
  return (event) => {
    const attribute = (key: string) => (Object.hasOwn(event.attributes, key) ? event.attributes[key] : undefined);
    const ids: Ids = {
      trace: event.context.traceId.toLowerCase(),
      error: attribute('metadata.error.eventId')?.replaceAll('-', '').toLowerCase(),
      commit: attribute('metadata.deployment.commit')?.toLowerCase(),
      release: attribute('metadata.deployment.release'),
      at: Date.parse(event.timestamp),
    };
    return (Object.keys(SHAPES) as LinkKind[]).flatMap((kind) => {
      const id = ids[kind];
      if (id === undefined || !SHAPES[kind].test(id)) return [];
      return configured.flatMap(({ name, build }) => {
        const url = build[kind]?.(id, ids.at);
        return url ? [{ kind, destination: name, url }] : [];
      });
    });
  };
}
