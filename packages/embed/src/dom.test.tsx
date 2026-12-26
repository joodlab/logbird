// @vitest-environment happy-dom
import type { AuditEvent } from '@logbird/sdk/read';
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick, reactive } from 'vue';
import { ViewerError, type ViewerClient } from './client';
import { ar, defineHistoryElement, en, type HistoryOptions, type MountedHistory, mountHistory } from './dom';
import { auditEvent, fakeClient, page, viewerToken } from './fixture';
import { LogbirdHistory as ReactHistory, useHistory as useReactHistory } from './react';
import { LogbirdHistory as VueHistory, useHistory as useVueHistory } from './vue';

let mounted: MountedHistory | undefined;
afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function show(client: ViewerClient, given: Partial<HistoryOptions> = {}) {
  mounted = mountHistory(document.body, { client, view: { kind: 'activity' }, timeZone: 'UTC', ...given });
  await settle();
  return shadow();
}
const shadow = (host: Element | null | undefined = document.body.firstElementChild) => host?.shadowRoot as ShadowRoot;
const text = (root: ShadowRoot, selector = '.root') => root.querySelector(selector)?.textContent ?? '';
const press = (root: ShadowRoot, label: string) => {
  const found = [...root.querySelectorAll('button')].find((button) => button.textContent === label);
  if (!found) throw new Error(`No button "${label}" in: ${text(root)}`);
  found.focus();
  found.click();
  return found;
};
/** Opens or closes an event by its row. */
const toggle = (root: ShadowRoot, index = 0) => {
  const row = root.querySelectorAll<HTMLButtonElement>('.row')[index];
  if (!row) throw new Error(`No event ${index} in: ${text(root)}`);
  row.focus();
  row.click();
  return row;
};
const having = (...events: AuditEvent[]) => fakeClient({ search: async () => page([], { data: events, total: events.length }) });

describe('list', () => {
  it('shows the summary first and the details on request', async () => {
    const root = await show(
      having(
        auditEvent('a', {
          outcome: 'denied',
          impersonator: { id: 'usr_2', name: 'Rita Support' },
          context: { ip: '203.0.113.9' },
          changes: [{ field: 'title', before: '', after: '<b>x</b>', beforeKind: 'absent', afterKind: 'string' }],
        }),
      ),
    );
    expect(text(root, '.event')).toContain('Event a');
    expect(text(root, '.event')).toContain('Impersonated by Rita Support');
    expect(text(root, '.outcome')).toBe('Denied');
    expect(text(root, '.event')).not.toContain('203.0.113.9');
    const row = toggle(root);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(root.getElementById(row.getAttribute('aria-controls') ?? '')?.hidden).toBe(false);
    // The row is the control, so its name is the summary and what follows it.
    expect(row.textContent).toContain('Event a');
    const labels = [...root.querySelectorAll('.fields > div > dt')].map((label) => label.textContent);
    expect(labels).toEqual(['Who', 'Email', 'Impersonated by', 'Time', 'Action', 'Result', 'Records', 'Changes', 'IP address']);
    // Recorded text is never read as HTML.
    expect(root.querySelector('b')).toBeNull();
    expect(text(root, '.value')).toBe('<b>x</b>');
    toggle(root);
    expect(row.getAttribute('aria-expanded')).toBe('false');
  });

  it('names the person under a summary only when the summary does not', async () => {
    const root = await show(having(auditEvent('a', { description: 'Lina Haddad renamed the guide' }), auditEvent('b')));
    const [named, unnamed] = [...root.querySelectorAll('.row .meta')].map((meta) => meta.textContent ?? '');
    expect(named).not.toContain('Lina Haddad');
    expect(unnamed).toContain('Lina Haddad');
  });

  it('says what a mask hides instead of leaving it out', async () => {
    const pseudonym = 'masked:0c829048f7359dac78870f66';
    const event = auditEvent('a', { actor: { type: 'user', id: 'usr_1', name: pseudonym, email: pseudonym } });
    const root = await show({ ...having(event), scope: () => ({ tenantId: 'biz_1', mask: ['ip', 'user_agent', 'actor_email'] }) });
    toggle(root);
    const fields = Object.fromEntries(
      [...root.querySelectorAll('.fields > div')].map((row) => [row.children[0]?.textContent, row.children[1]?.textContent]),
    );
    expect(fields).toMatchObject({ Who: 'Hidden name 0c8290', Email: 'Hidden', 'IP address': 'Hidden', Browser: 'Hidden' });
    expect(text(root)).not.toContain('masked:');
  });

  it('loads more without losing open events or keyboard focus', async () => {
    const pages = [page(['c', 'b'], { nextCursor: 'n', total: 10_001, totalExact: false }), page(['a'])];
    const root = await show(fakeClient({ search: async () => pages.shift() ?? page([]) }));
    const status = root.querySelector('[role=status]');
    expect(status?.textContent).toBe('Showing 2 of at least 10,001 events');
    expect(status?.classList.contains('visually-hidden')).toBe(false);
    toggle(root);
    const more = press(root, 'Load more');
    expect(more.textContent).toBe('Loading');
    expect(more.getAttribute('aria-disabled')).toBe('true');
    expect(root.activeElement).toBe(more);
    await settle();
    expect(root.querySelectorAll('.event')).toHaveLength(3);
    expect(root.querySelector('[aria-expanded=true]')).not.toBeNull();
    // A complete list is announced, not shown beside the events.
    expect(status?.textContent).toBe('3 events');
    expect(status?.classList.contains('visually-hidden')).toBe(true);
    expect(root.activeElement).toBe(root.querySelectorAll('.event')[2]?.querySelector('.row'));
  });

  it('keeps the list in place while a filter loads', async () => {
    const queries: (string | undefined)[] = [];
    const root = await show(
      fakeClient({
        search: async ({ q }) => {
          queries.push(q);
          return page(q ? [] : ['a']);
        },
      }),
      { categories: [{ label: 'Articles', actions: ['article.*'] }] },
    );
    const [, category, result] = root.querySelectorAll('select');
    for (const select of [category, result]) {
      if (!select) throw new Error('missing filter');
      select.value = '1';
      select.dispatchEvent(new Event('change'));
    }
    expect(root.querySelectorAll('.event')).toHaveLength(1);
    expect(root.querySelector('.events')?.getAttribute('aria-busy')).toBe('true');
    await settle();
    expect(queries.at(-1)).toBe('outcome:"success" AND action:(article.*)');
    expect(root.querySelectorAll('.event')).toHaveLength(0);
    expect(text(root, '[role=status]')).toBe('No events match these filters.');
  });

  it('offers to try again after a failure, but not when the scope changed', async () => {
    const answers: (Error | null)[] = [new ViewerError('unavailable'), null];
    const root = await show(
      fakeClient({
        search: async () => {
          const error = answers.shift();
          if (error) throw error;
          return page(['a']);
        },
      }),
    );
    expect(text(root, '[role=alert] p')).toBe('The history could not be loaded.');
    press(root, 'Try again');
    await settle();
    expect(root.querySelectorAll('.event')).toHaveLength(1);
    mounted?.destroy();
    const changed = await show(fakeClient({ search: () => Promise.reject(new ViewerError('scope_changed')) }));
    expect(text(changed, '[role=alert]')).toBe('Your access has changed. Reload the page.');
  });
});

describe('views', () => {
  it('opens a record from an event and returns to the same place', async () => {
    const root = await show(having(auditEvent('a')));
    toggle(root);
    const link = press(root, 'Spring guide');
    await settle();
    expect(text(root, 'h2')).toBe('History of Spring guide');
    expect(root.activeElement).toBe(root.querySelector('h2'));
    expect(text(root)).toContain('Earlier events are not available. Events are kept for 90 days.');
    press(root, 'Back');
    expect(text(root, 'h2')).toBe('Activity');
    expect(root.activeElement).toBe(link);
  });

  it('lets the page handle navigation', async () => {
    const onNavigate = vi.fn(() => false);
    const client = having(auditEvent('a'));
    const root = await show(client, { onNavigate });
    toggle(root);
    press(root, 'Lina Haddad');
    const view = { kind: 'actor', actorId: 'usr_1', name: 'Lina Haddad' } as const;
    expect(onNavigate).toHaveBeenCalledWith(view);
    expect(text(root, 'h2')).toBe('Activity');
    // The page then shows that view itself, and the keyboard stays in the history.
    mounted?.update({ client, view, timeZone: 'UTC', onNavigate });
    expect(text(root, 'h2')).toBe('Activity by Lina Haddad');
    expect(root.activeElement).toBe(root.querySelector('h2'));
  });

  it('shows changes in a record history, and all of them for one event', async () => {
    const changes = Array.from({ length: 12 }, (_, index) => ({ field: `f${index}`, before: 'a', after: 'b' }));
    const event = auditEvent('a', { changes, attributes: { 'logbird.truncated.changes': '300' } });
    const root = await show(having(event), { view: { kind: 'record', record: { type: 'article', id: 'art_1' } } });
    expect(root.querySelectorAll('.preview .field')).toHaveLength(2);
    expect(text(root, '.preview')).toContain('10 more changes');
    mounted?.destroy();
    const detail = { event, parents: [auditEvent('p')], childCount: 0, operationSize: 0 };
    const single = await show(fakeClient({ event: async () => detail }), { view: { kind: 'event', eventId: 'a' } });
    expect(text(single)).toContain('Caused by Event p');
    expect(single.querySelectorAll('.field')).toHaveLength(10);
    press(single, 'Show all 12 changes');
    expect(single.querySelectorAll('.field')).toHaveLength(12);
    expect(text(single)).toContain('This event had 300 changes. Only 12 can be shown.');
  });

  it('keeps the differing part of a long value in sight', async () => {
    const long = 'word '.repeat(200);
    const event = auditEvent('a', { changes: [{ field: 'body', before: `${long}old ${long}`, after: `${long}new ${long}` }] });
    const root = await show(having(event), { view: { kind: 'record', record: { type: 'article', id: 'art_1' } } });
    expect([...root.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual(['old', 'new']);
    expect(text(root, '.value').length).toBeLessThan(200);
    press(root, 'Show full value');
    expect(text(root, '.value')).toBe(`${long}old ${long}`);
  });

  it('says that an event is not available', async () => {
    const root = await show(fakeClient(), { view: { kind: 'event', eventId: 'gone' } });
    expect(text(root)).toContain('This event is not available.');
  });
});

describe('language', () => {
  it('has the same texts in both languages', () => {
    expect(Object.keys(ar).sort()).toEqual(Object.keys(en).sort());
    expect(Object.keys(ar.errors).sort()).toEqual(Object.keys(en.errors).sort());
    expect(Object.keys(ar.outcomes).sort()).toEqual(Object.keys(en.outcomes).sort());
  });
  it('shows Arabic from right to left with its plural forms', async () => {
    const root = await show(having(auditEvent('a'), auditEvent('b')), { locale: 'ar', messages: { activity: 'سجل النشاط' } });
    expect(root.querySelector('.root')?.getAttribute('dir')).toBe('rtl');
    expect(text(root, 'h2')).toBe('سجل النشاط');
    expect(text(root, '[role=status]')).toBe('حدثان');
  });
  it('shows Gregorian dates unless another calendar is asked for', async () => {
    expect(text(await show(having(auditEvent('a')), { locale: 'ar-SA-u-nu-latn' }), 'time')).toContain('2026');
  });
});

describe('custom element', () => {
  it('mounts from attributes and shows nothing while an id is missing', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      const body = String(url).startsWith('/token')
        ? viewerToken()
        : String(url).endsWith('/v1/project')
          ? { retentionDays: 90, oldestEventAt: '2026-11-01T00:00:00.000Z' }
          : page(['a'], { range: { from: '2026-11-01T00:00:00.000Z', to: '2299-12-31T23:59:59.999Z' } });
      return new Response(JSON.stringify(body));
    });
    defineHistoryElement();
    defineHistoryElement();
    document.body.innerHTML =
      '<logbird-history endpoint="https://audit.example.invalid" token-url="/token" view="record" record-type="article"></logbird-history>';
    const element = document.body.firstElementChild as HTMLElement;
    await settle();
    expect(element.childElementCount).toBe(0);
    element.setAttribute('record-id', 'art_1');
    await settle();
    await vi.waitFor(() => expect(text(shadow(element.firstElementChild), '.event')).toContain('Event a'));
    element.remove();
    await settle();
    expect(element.childElementCount).toBe(0);
  });
});

describe('React', () => {
  it('mounts once in strict mode, updates and cleans up', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const client = having(auditEvent('a'));
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    const render = (locale: string) =>
      act(async () => {
        root.render(
          <StrictMode>
            <ReactHistory className="box" client={client} locale={locale} view={{ kind: 'activity' }} />
          </StrictMode>,
        );
      });
    await render('en');
    const box = document.querySelector('.box');
    expect(box?.childElementCount).toBe(1);
    await render('ar');
    expect(text(shadow(box?.firstElementChild), 'h2')).toBe(ar.activity);
    await act(async () => root.unmount());
    expect(document.querySelector('.box')).toBeNull();
  });
  it('gives the state to your own markup', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const client = having(auditEvent('a'), auditEvent('b'));
    function Count() {
      const { events, status } = useReactHistory(client, { kind: 'actor', actorId: 'usr_1' });
      return <p>{`${status} ${events.length}`}</p>;
    }
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () =>
      root.render(
        <StrictMode>
          <Count />
        </StrictMode>,
      ),
    );
    expect(document.querySelector('p')?.textContent).toBe('ready 2');
    await act(async () => root.unmount());
  });
});

describe('Vue', () => {
  it('follows options changed in place and cleans up', async () => {
    const options = reactive({ client: having(auditEvent('a')), view: { kind: 'activity' }, locale: 'en' }) as HistoryOptions;
    const container = document.body.appendChild(document.createElement('div'));
    const app = createApp(VueHistory, { options });
    app.mount(container);
    await settle();
    const host = () => container.firstElementChild?.firstElementChild;
    expect(text(shadow(host()), 'h2')).toBe('Activity');
    options.locale = 'ar';
    await nextTick();
    expect(text(shadow(host()), 'h2')).toBe(ar.activity);
    app.unmount();
    expect(container.childElementCount).toBe(0);
  });
  it('gives the state to your own markup and follows its source', async () => {
    const asked: (string | undefined)[] = [];
    const client = fakeClient({
      search: async ({ q }) => {
        asked.push(q);
        return page(['a']);
      },
    });
    const person = reactive({ id: 'usr_1' });
    const app = createApp(
      defineComponent(() => {
        const { state } = useVueHistory(client, () => ({ kind: 'actor', actorId: person.id }));
        return () => h('p', `${state.value.status} ${state.value.events.length}`);
      }),
    );
    app.mount(document.body.appendChild(document.createElement('div')));
    await settle();
    expect(document.querySelector('p')?.textContent).toBe('ready 1');
    person.id = 'usr_2';
    await settle();
    expect(asked).toEqual(['actor:"usr_1"', 'actor:"usr_2"']);
    app.unmount();
  });
});
