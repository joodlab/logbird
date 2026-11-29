import { normalizeEvent } from '@logbird/clickhouse';
import { expect, it } from 'vitest';
import { enrichEvent } from './event-enrichment';

const chrome = ' AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const normalized = (context: object) => {
  const result = normalizeEvent({ action: 'qa.enrichment', context }, { projectId: 'qa-enrichment-unit', receivedAt: new Date() });
  if (!result.ok) throw new Error(result.reason);
  return result.row;
};

it.each([
  ['Macintosh; Intel Mac OS X 10_15_7', 'macOS'],
  ['Windows NT 10.0; Win64; x64', 'Windows'],
  ['Linux; Android 10; K', 'Android'],
])('omits the frozen OS version in %s', (platform, name) => {
  const row = normalized({ userAgent: `Mozilla/5.0 (${platform})${chrome}` });
  enrichEvent(row);
  expect(row.client_os).toBe(name);
  expect(row.client_os_version).toBeUndefined();
});

it('preserves sender software pairs and retains exact reported versions for an unfilled pair', () => {
  const row = normalized({
    userAgent: `Mozilla/5.0 (Linux; Android 10; CUBOT X30)${chrome}`,
    client: { browser: { version: '1.2' } },
  });
  enrichEvent(row);
  expect(row.client_browser).toBeUndefined();
  expect(row.client_browser_version).toBe('1.2');
  expect(row.client_os_version).toBe('10');
});

it('records a TV and retains a sender device outside the known vocabulary', () => {
  const userAgent = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 SamsungBrowser/3.0 Chrome/76.0.3809.146 TV Safari/537.36';
  const tv = normalized({ userAgent });
  const other = normalized({ userAgent, client: { device: 'game-console' } });
  enrichEvent(tv);
  enrichEvent(other);
  expect(tv.client_device).toBe('tv');
  expect(other.client_device).toBe('game-console');
});
