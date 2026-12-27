/** Colours come from the page's own text colour unless a `--logbird-*` property is set, so light and dark both work. */
export const css = `
:host { display: block; }
.root {
  container-type: inline-size;
  color: var(--logbird-text, inherit);
  background: var(--logbird-background, transparent);
  font-family: var(--logbird-font, inherit);
  font-size: var(--logbird-font-size, 1rem);
  line-height: 1.5;
  text-align: start;
  --muted: var(--logbird-muted, color-mix(in srgb, currentColor 72%, transparent));
  --border: var(--logbird-border, color-mix(in srgb, currentColor 18%, transparent));
  --control: var(--logbird-control-border, color-mix(in srgb, currentColor 55%, transparent));
  --accent: var(--logbird-accent, currentColor);
  --danger: var(--logbird-danger, color-mix(in srgb, #d00 50%, currentColor));
  --radius: var(--logbird-radius, 0.375rem);
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
h1, h2, h3, h4, h5, h6, p, ol, ul, dl, dd { margin: 0; padding: 0; }
ol, ul { list-style: none; }
h1, h2, h3, h4, h5, h6 { font-size: 1.25em; font-weight: 600; line-height: 1.3; }
bdi, dd, .summary, .heading { overflow-wrap: anywhere; }
button, select { font: inherit; color: inherit; }
button { cursor: pointer; }
.button, select {
  min-height: 2.5rem;
  padding: 0.375rem 0.75rem;
  border: 1px solid var(--control);
  border-radius: var(--radius);
  background: transparent;
}
select { width: 100%; }
option { color: CanvasText; background: Canvas; }
.link, .more {
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  text-align: start;
  text-decoration: underline;
  text-underline-offset: 0.2em;
}
.more { min-height: 2rem; }
.button:hover { background: color-mix(in srgb, currentColor 8%, transparent); }
.link:hover, .more:hover { text-decoration-thickness: 2px; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.heading:focus { outline: none; }
.button[aria-disabled] { cursor: default; opacity: 0.65; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.screen, .details, .changes, .stack { display: grid; gap: 1rem; }
.screen > * { min-width: 0; }
.back { justify-self: start; }
.bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem 1rem; }
.filters { display: grid; gap: 0.75rem; }
.filter { display: grid; gap: 0.25rem; }
.status, .note, .meta, .cause, dt { color: var(--muted); }
.status, .note { font-size: 0.875em; }
.event { border-block-start: 1px solid var(--border); }
.row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  column-gap: 1rem;
  width: 100%;
  padding: 0.875rem 0;
  border: 0;
  background: none;
  text-align: start;
}
.row > span { grid-column: 1; }
/* The cue that a row opens. Drawn here, so it needs no image and follows the text colour and direction. */
.row::after {
  content: '';
  grid-area: 1 / 2 / span 2;
  width: 0.5rem;
  height: 0.5rem;
  margin-inline: 0.25rem;
  border: solid var(--muted);
  border-width: 0 2px 2px 0;
  transform: rotate(45deg);
}
.row[aria-expanded=true]::after { transform: rotate(-135deg); }
.row:hover .summary { text-decoration: underline; text-underline-offset: 0.2em; }
.events > .event:last-child { border-block-end: 1px solid var(--border); }
.events[aria-busy=true] { opacity: 0.6; }
.summary { font-weight: 500; }
.meta { display: flex; flex-wrap: wrap; gap: 0 1rem; }
.outcome { font-weight: 500; color: var(--danger); }
.outcome[data-outcome=partial], .outcome[data-outcome=unknown] { color: inherit; }
.cause, .preview, .details { padding-block-end: 0.875rem; }
.fields { display: grid; gap: 0.75rem; }
.records { display: grid; gap: 0.25rem; }
.records li { display: flex; flex-wrap: wrap; gap: 0 0.75rem; }
.field { font-weight: 600; }
.values { display: grid; gap: 0.25rem; }
.value { white-space: pre-wrap; }
.value mark { color: inherit; border-radius: 0.125rem; }
.was mark { background: var(--logbird-removed, color-mix(in srgb, #d00 22%, transparent)); }
.now mark { background: var(--logbird-added, color-mix(in srgb, #080 24%, transparent)); }
.word { font-style: italic; }
.links { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.error { display: grid; gap: 0.75rem; justify-items: start; }
.placeholder { height: 4.75rem; border-block-start: 1px solid var(--border); padding-block: 0.875rem; display: grid; align-content: start; gap: 0.625rem; }
.placeholder::before, .placeholder::after { content: ''; height: 0.875rem; border-radius: var(--radius); background: var(--border); }
.placeholder::before { width: 60%; }
.placeholder::after { width: 35%; }
@container (min-width: 34rem) {
  .filters { grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); max-width: 45rem; }
  .fields > div { display: grid; grid-template-columns: 9rem minmax(0, 1fr); gap: 1rem; }
  .values.both { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
}
@media (pointer: coarse) {
  .button, select, .more { min-height: 2.75rem; }
  .records .link, .person { min-height: 2.75rem; }
}
@media (forced-colors: active) {
  .value mark { background: Mark; color: MarkText; }
}
`;
