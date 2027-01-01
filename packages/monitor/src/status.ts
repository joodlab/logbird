import type { CheckId } from './config.ts';
import type { State } from './state.ts';

/** The public components of docs/alerts-status.md and the check that speaks for each. Sign-in email has none yet. */
const COMPONENTS: { id: string; name: string; check: CheckId | null }[] = [
  { id: 'api', name: 'Console and API', check: 'readiness' },
  { id: 'ingestion', name: 'Event ingestion', check: 'ingest' },
  { id: 'search', name: 'Event search and read', check: 'read' },
  { id: 'background', name: 'Background processing and retention', check: 'worker' },
  { id: 'email', name: 'Sign-in email', check: null },
];

type ComponentState = 'operational' | 'disrupted' | 'unknown' | 'not_monitored';
const NOTICE_STATES = ['investigating', 'identified', 'monitoring', 'resolved', 'maintenance'] as const;
export interface Notice {
  title: string;
  updates: { at: string; state: (typeof NOTICE_STATES)[number]; message: string }[];
}
export interface PublicStatus {
  version: 1;
  generatedAt: string;
  /** A reader must distrust the states once the file is older than this: the monitor has stopped. */
  staleAfterSeconds: number;
  overall: Exclude<ComponentState, 'not_monitored'>;
  components: { id: string; name: string; state: ComponentState; since: string | null }[];
  notices: Notice[];
}

/**
 * A component is disrupted only while its alert is open, so one failed request does not flip the page, and operational
 * only after a pass. Anything not yet or no longer evaluated is unknown.
 */
function componentState(state: State, check: CheckId | null, active: CheckId[]): { state: ComponentState; since: string | null } {
  if (!(check && active.includes(check))) return { state: 'not_monitored', since: null };
  const current = state.checks[check];
  if (current?.firingSince) return { state: 'disrupted', since: current.firingSince };
  if (!current?.lastOkAt || current.last?.outcome === 'unknown') return { state: 'unknown', since: null };
  return { state: 'operational', since: null };
}

export function publicStatus(state: State, active: CheckId[], notices: Notice[], generatedAt: string, staleAfterSeconds: number): PublicStatus {
  const components = COMPONENTS.map(({ id, name, check }) => ({ id, name, ...componentState(state, check, active) }));
  const states = components.map((component) => component.state);
  const overall = states.includes('disrupted') ? 'disrupted' : states.includes('unknown') ? 'unknown' : 'operational';
  return { version: 1, generatedAt, staleAfterSeconds, overall, components, notices };
}

const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

/**
 * Reads the notices an operator wrote: `[{ "title", "updates": [{ "at", "state", "message" }] }]`. Throws on anything
 * else, so a typing mistake never reaches the public page half-rendered.
 */
export function parseNotices(text: string): Notice[] {
  const problem = (message: string) => new Error(`Notices file: ${message}`);
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed) || parsed.length > 20) throw problem('expected a list of at most 20 notices.');
  return parsed.map((notice: Partial<Notice> | null, index) => {
    const title = notice?.title;
    if (typeof title !== 'string' || !title.trim() || title.length > 140)
      throw problem(`notice ${index + 1} needs a title of at most 140 characters.`);
    if (!(Array.isArray(notice?.updates) && notice.updates.length) || notice.updates.length > 50)
      throw problem(`notice ${index + 1} needs 1 to 50 updates.`);
    const updates = notice.updates.map((update: Partial<Notice['updates'][number]> | null) => {
      const { at, state, message } = update ?? {};
      if (typeof at !== 'string' || !UTC_TIMESTAMP.test(at) || Number.isNaN(Date.parse(at)))
        throw problem(`notice ${index + 1}: "at" must be a UTC time such as 2027-01-02T10:30:00Z.`);
      if (!NOTICE_STATES.includes(state as Notice['updates'][number]['state']))
        throw problem(`notice ${index + 1}: "state" must be one of ${NOTICE_STATES.join(', ')}.`);
      if (typeof message !== 'string' || !message.trim() || message.length > 2000)
        throw problem(`notice ${index + 1}: "message" must be text of at most 2000 characters.`);
      return { at, state: state as Notice['updates'][number]['state'], message };
    });
    // Newest first, whatever order they were typed in.
    return { title, updates: updates.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) };
  });
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] as string);
const utc = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const STATE_LABEL: Record<ComponentState, string> = {
  operational: 'Operational',
  disrupted: 'Disrupted',
  unknown: 'Not known',
  not_monitored: 'Not monitored',
};
const OVERALL: Record<PublicStatus['overall'], string> = {
  operational: 'All monitored components are operational',
  disrupted: 'Some components are disrupted',
  unknown: 'The state of some components is not known',
};

const STYLE = `
:root { color-scheme: light dark; --text: #16181d; --muted: #5b6270; --line: #e3e5ea; --page: #fbfbfc; --card: #fff; --ok: #1a7f4b; --bad: #b42318; --unsure: #8a5a00; }
@media (prefers-color-scheme: dark) { :root { --text: #eceef2; --muted: #9aa1ae; --line: #2a2e37; --page: #101216; --card: #171a20; --ok: #4cc38a; --bad: #ff8a7a; --unsure: #e2b04a; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 42rem; margin: 0 auto; padding: 3rem 1.25rem; }
h1 { font-size: 1.125rem; margin: 0 0 2rem; letter-spacing: -0.01em; }
h2 { font-size: 1rem; margin: 2.5rem 0 0.75rem; }
h3 { font-size: 1rem; margin: 0 0 0.5rem; }
.overall { font-size: 1.5rem; font-weight: 600; line-height: 1.25; margin: 0 0 0.5rem; }
.muted, time { color: var(--muted); font-size: 0.875rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 0.5rem; }
ul { list-style: none; margin: 0; padding: 0; }
.components li { display: flex; justify-content: space-between; gap: 1rem; padding: 0.875rem 1rem; }
.components li + li { border-top: 1px solid var(--line); }
.state { font-weight: 600; text-align: right; }
.state .muted { display: block; font-weight: 400; }
.operational { color: var(--ok); } .disrupted { color: var(--bad); } .unknown { color: var(--unsure); } .not_monitored { color: var(--muted); font-weight: 400; }
.notice { padding: 1rem; margin-bottom: 0.75rem; }
.notice li + li { margin-top: 0.75rem; }
.notice p { margin: 0; }
#stale { padding: 0.875rem 1rem; margin-bottom: 1.5rem; color: var(--bad); font-weight: 600; }
footer { margin-top: 2.5rem; }
`;

/** One self-contained page: no script or asset from another origin, so it can be served from any static host. */
export function renderHtml(status: PublicStatus): string {
  const components = status.components
    .map(({ name, state, since }) => {
      const detail = since ? ` <span class="muted">since ${utc(since)}</span>` : '';
      return `<li><span>${escapeHtml(name)}</span><span class="state ${state}">${STATE_LABEL[state]}${detail}</span></li>`;
    })
    .join('\n        ');
  const notices = status.notices
    .map(({ title, updates }) => {
      const items = updates
        .map(
          ({ at, state, message }) =>
            `<li><time datetime="${escapeHtml(at)}">${utc(at)}</time> · <strong>${capitalize(state)}</strong><p>${escapeHtml(message)}</p></li>`,
        )
        .join('\n          ');
      return `<article class="card notice">\n        <h3>${escapeHtml(title)}</h3>\n        <ul>\n          ${items}\n        </ul>\n      </article>`;
    })
    .join('\n      ');
  const minutes = Math.ceil(status.staleAfterSeconds / 60);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="refresh" content="60">
    <title>Logbird status</title>
    <style>${STYLE}</style>
  </head>
  <body>
    <main>
      <h1>Logbird status</h1>
      <p id="stale" class="card" hidden>These checks have stopped reporting. The states below are out of date.</p>
      <p class="overall">${OVERALL[status.overall]}</p>
      <p class="muted">Last checked <time id="checked" datetime="${status.generatedAt}">${utc(status.generatedAt)}</time>. If that is more than ${minutes} minutes ago, the states below are out of date.</p>
      <h2>Components</h2>
      <ul class="card components">
        ${components}
      </ul>
      ${notices ? `<h2>Notices</h2>\n      ${notices}` : ''}
      <footer class="muted">
        <p>Automated checks, run from outside Logbird's own hosting, show whether requests succeed. They do not show whether data was affected: only a notice written by an operator says that.</p>
      </footer>
    </main>
    <script>
      if (Date.now() - Date.parse(${JSON.stringify(status.generatedAt)}) > ${status.staleAfterSeconds * 1000}) document.getElementById('stale').hidden = false;
    </script>
  </body>
</html>
`;
}
