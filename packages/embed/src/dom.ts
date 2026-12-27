import { createViewerClient, tokenFromUrl } from './client';
import { createContext, type HistoryOptions, type HistoryView, layoutKey } from './view/context';
import { button, h } from './view/elements';
import { eventScreen, listScreen, type Screen } from './view/screens';
import { css } from './view/styles';

export type { HistoryOptions, HistoryView, Labels } from './view/context';
export { ar, en, type Messages } from './view/messages';

export interface MountedHistory {
  /** Applies new options. A new client, view, language or layout starts again; new callbacks do not. */
  update(options: HistoryOptions): void;
  destroy(): void;
}

let sheet: CSSStyleSheet | undefined;
/** A constructed stylesheet works under a strict Content-Security-Policy, where a style element would be refused. */
function addStyles(root: ShadowRoot) {
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
  }
  root.adoptedStyleSheets = [sheet];
}

/** Shows a history inside `container`, isolated from the page's styles. */
export function mountHistory(container: Element, options: HistoryOptions): MountedHistory {
  let current = options;
  // Kept apart from the options, which the page may change in place.
  let built = { client: options.client, key: layoutKey(options) };
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  addStyles(shadow);
  let stack: { screen: Screen; opener?: HTMLElement }[] = [];

  function build() {
    for (const { screen } of stack) screen.destroy();
    const context = createContext(() => current, navigate);
    const root = h('div', { class: 'root', lang: context.locale, dir: context.dir });
    const open = (view: HistoryView) => (view.kind === 'event' ? eventScreen(context, view) : listScreen(context, view));
    function navigate(view: HistoryView, opener: HTMLElement) {
      if (current.onNavigate?.(view) === false) return;
      const screen = open(view);
      screen.element.prepend(button(context.t.back, back, 'button back'));
      stack.push({ screen, opener });
      root.replaceChildren(screen.element);
      screen.heading.focus();
    }
    function back() {
      const left = stack.pop();
      left?.screen.destroy();
      const top = stack.at(-1);
      if (!top) return;
      root.replaceChildren(top.screen.element);
      (left?.opener?.isConnected ? left.opener : top.screen.heading).focus();
    }
    const first = open(current.view);
    stack = [{ screen: first }];
    root.append(first.element);
    shadow.replaceChildren(root);
  }

  build();
  container.append(host);
  return {
    update(next) {
      current = next;
      const key = layoutKey(next);
      if (next.client === built.client && key === built.key) return;
      built = { client: next.client, key };
      // A page that handles navigation itself passes the next view here: the keyboard stays in the history.
      const focused = shadow.activeElement !== null;
      build();
      if (focused) stack[0]?.screen.heading.focus();
    },
    destroy() {
      for (const { screen } of stack) screen.destroy();
      stack = [];
      host.remove();
    },
  };
}

const ATTRIBUTES = [
  'endpoint',
  'token-url',
  'view',
  'record-type',
  'record-id',
  'actor-id',
  'operation-id',
  'event-id',
  'name',
  'locale',
  'time-zone',
] as const;

/**
 * Registers `<logbird-history>`. Set `endpoint` and `token-url` for a complete embed without any other code, or set the
 * element's `options` property for everything `mountHistory` accepts. There is no attribute for a token.
 */
export function defineHistoryElement(name = 'logbird-history'): void {
  if (customElements.get(name)) return;
  // Declared here because HTMLElement does not exist where a server renders the page.
  customElements.define(
    name,
    class extends HTMLElement {
      static observedAttributes = [...ATTRIBUTES];
      #options: Partial<HistoryOptions> = {};
      #mounted: MountedHistory | undefined;
      #client: { key: string; client: HistoryOptions['client'] } | undefined;
      #queued = false;

      get options(): Partial<HistoryOptions> {
        return this.#options;
      }
      set options(options: Partial<HistoryOptions>) {
        this.#options = options;
        this.#queue();
      }
      connectedCallback() {
        // Set before the element was registered: a plain property would hide the accessor.
        if (Object.hasOwn(this, 'options')) {
          const early = this.options;
          delete (this as { options?: unknown }).options;
          this.#options = early;
        }
        this.#queue();
      }
      disconnectedCallback() {
        this.#queue();
      }
      attributeChangedCallback() {
        this.#queue();
      }
      /** Several attributes usually change together, and a move is a disconnect and a connect: apply them once. */
      #queue() {
        if (this.#queued) return;
        this.#queued = true;
        queueMicrotask(() => {
          this.#queued = false;
          this.#apply();
        });
      }
      #apply() {
        const options = this.isConnected ? this.#read() : undefined;
        if (options && this.#mounted) this.#mounted.update(options);
        else if (options) this.#mounted = mountHistory(this, options);
        else {
          this.#mounted?.destroy();
          this.#mounted = undefined;
        }
      }
      #read(): HistoryOptions | undefined {
        const attribute = (key: (typeof ATTRIBUTES)[number]) => this.getAttribute(key) ?? undefined;
        const client = this.#options.client ?? this.#ownClient(attribute('endpoint'), attribute('token-url'));
        const view = this.#options.view ?? viewFrom(attribute);
        if (!client || !view) return undefined;
        return { locale: attribute('locale'), timeZone: attribute('time-zone'), ...this.#options, client, view };
      }
      #ownClient(endpoint: string | undefined, tokenUrl: string | undefined) {
        if (!endpoint || !tokenUrl) return undefined;
        const key = JSON.stringify([endpoint, tokenUrl]);
        if (this.#client?.key !== key) this.#client = { key, client: createViewerClient({ endpoint, getToken: tokenFromUrl(tokenUrl) }) };
        return this.#client.client;
      }
    },
  );
}

/** Undefined while a needed id is missing: an incomplete element shows nothing rather than a wider history. */
function viewFrom(attribute: (key: (typeof ATTRIBUTES)[number]) => string | undefined): HistoryView | undefined {
  const name = attribute('name');
  switch (attribute('view') ?? 'activity') {
    case 'activity':
      return { kind: 'activity' };
    case 'record': {
      const type = attribute('record-type');
      const id = attribute('record-id');
      return type && id ? { kind: 'record', record: { type, id, name } } : undefined;
    }
    case 'actor': {
      const actorId = attribute('actor-id');
      return actorId ? { kind: 'actor', actorId, name } : undefined;
    }
    case 'operation': {
      const operationId = attribute('operation-id');
      return operationId ? { kind: 'operation', operationId } : undefined;
    }
    case 'event': {
      const eventId = attribute('event-id');
      return eventId ? { kind: 'event', eventId } : undefined;
    }
    default:
      return undefined;
  }
}
