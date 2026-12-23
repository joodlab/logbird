import type { AuditEvent } from '@logbird/sdk/read';
import { expect, it } from 'vitest';
import { createLinks, type Destination } from './links';

const TRACE = '0af7651916cd43dd8448eb211c80319c';
const ERROR = 'c'.repeat(32);
const COMMIT = 'a'.repeat(40);
const at = Date.parse('2026-12-01T10:00:00.000Z');
const event = (attributes: Record<string, string>, traceId = '') =>
  ({ timestamp: new Date(at).toISOString(), context: { traceId }, attributes }) as unknown as AuditEvent;
const full = event({ 'metadata.error.eventId': ERROR, 'metadata.deployment.commit': COMMIT, 'metadata.deployment.release': 'rates@7.1' }, TRACE);
const urls = (destination: Destination, from = full) => Object.fromEntries(createLinks([destination])(from).map(({ kind, url }) => [kind, url]));

it('links to nothing without a destination, or for an event that names nothing', () => {
  expect(createLinks([])(full)).toEqual([]);
  expect(createLinks([{ type: 'datadog' }, { type: 'github', repository: 'o/r' }])(event({}))).toEqual([]);
});

it('builds each destination from its configuration', () => {
  expect(urls({ type: 'clickstack', url: 'https://hyperdx.example.test/', traceSource: 'Traces' })).toEqual({
    trace: `https://hyperdx.example.test/search?source=Traces&traceId=${TRACE}&from=${at - 3_600_000}&to=${at + 3_600_000}`,
  });
  const grafana = new URL(urls({ type: 'grafana', url: 'https://grafana.example.test', tempoUid: 'tempo-1' }).trace as string);
  expect([grafana.pathname, grafana.searchParams.get('schemaVersion'), grafana.searchParams.get('orgId')]).toEqual(['/explore', '1', '1']);
  expect(JSON.parse(grafana.searchParams.get('panes') as string)).toMatchObject({ trace: { datasource: 'tempo-1', queries: [{ query: TRACE }] } });
  const sentry = 'https://sentry.io/organizations/hotel';
  expect(urls({ type: 'sentry', organization: 'hotel', project: 'rates' })).toEqual({
    trace: `${sentry}/traces/trace/${TRACE}/`,
    error: `${sentry}/projects/rates/events/${ERROR}/`,
    release: `${sentry}/releases/rates%407.1/`,
  });
  expect(urls({ type: 'sentry', organization: 'hotel' })).not.toHaveProperty('error');
  expect(urls({ type: 'datadog', url: 'https://app.datadoghq.eu' })).toEqual({ trace: `https://app.datadoghq.eu/apm/trace/${TRACE}` });
  expect(urls({ type: 'github', repository: 'hotel/rates' })).toEqual({
    commit: `https://github.com/hotel/rates/commit/${COMMIT}`,
    release: 'https://github.com/hotel/rates/releases/tag/rates%407.1',
  });
  expect(urls({ type: 'template', name: 'Jaeger', trace: 'http://localhost:16686/trace/{traceId}' })).toEqual({
    trace: `http://localhost:16686/trace/${TRACE}`,
  });
});

it('drops an id that is not exactly the expected shape', () => {
  const all: Destination[] = [
    { type: 'sentry', organization: 'hotel', project: 'rates' },
    { type: 'github', repository: 'hotel/rates' },
    { type: 'template', name: 'Other', trace: 'https://t.example.test/{traceId}', release: 'https://t.example.test/r/{release}' },
  ];
  for (const bad of ['../../evil', '//evil.test', 'x?y=1', 'javascript:alert(1)', '..', '', `${TRACE}\n`]) {
    const hostile = event({ 'metadata.error.eventId': bad, 'metadata.deployment.commit': bad, 'metadata.deployment.release': bad }, bad);
    expect(createLinks(all)(hostile), bad).toEqual([]);
  }
  expect(createLinks(all)(event({}, '0'.repeat(32)))).toEqual([]);
});

it.each<[string, unknown]>([
  ['plain http', { type: 'datadog', url: 'http://datadog.example.test' }],
  ['another scheme', { type: 'datadog', url: 'javascript:alert(1)' }],
  ['credentials', { type: 'datadog', url: 'https://user:pass@example.test' }],
  ['a query', { type: 'grafana', url: 'https://g.example.test/?a=1', tempoUid: 'x' }],
  ['a repository path', { type: 'github', repository: 'a/b/c' }],
  ['a dot segment', { type: 'github', repository: '../b' }],
  ['an unknown type', { type: 'other' }],
  ['a template with the id in the host', { type: 'template', name: 'x', trace: 'https://{traceId}.example.test/' }],
  ['a template over http', { type: 'template', name: 'x', trace: 'http://t.example.test/{traceId}' }],
  ['a template with credentials', { type: 'template', name: 'x', trace: 'https://u:p@t.example.test/{traceId}' }],
  ['a template without a placeholder', { type: 'template', name: 'x', trace: 'https://t.example.test/' }],
  ['a template with two', { type: 'template', name: 'x', trace: 'https://t.example.test/{traceId}/{commit}' }],
  ['a template without a name', { type: 'template', trace: 'https://t.example.test/{traceId}' }],
])('refuses a destination with %s', (_, destination) => {
  expect(() => createLinks([destination as Destination])).toThrow(TypeError);
});
