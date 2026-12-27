import { expect, it } from 'vitest';
import { readConfig } from './config';

const env = { LOGBIRD_ENDPOINT: 'https://audit.example.test/', LOGBIRD_READ_KEY: 'lb_read_fictional', LOGBIRD_SCOPE: '{"tenantId":"hotel-palm"}' };

it('reads the settings, with values of changes and links off', () => {
  expect(readConfig(env)).toEqual({
    endpoint: 'https://audit.example.test',
    readKey: 'lb_read_fictional',
    scope: { tenantId: 'hotel-palm', mask: ['ip', 'user_agent', 'actor_email'] },
    links: [],
    changeValues: false,
  });
  expect(readConfig({ ...env, LOGBIRD_ENDPOINT: 'http://127.0.0.1:4601' }).endpoint).toBe('http://127.0.0.1:4601');
  expect(readConfig({ ...env, LOGBIRD_ENDPOINT: 'http://logbird:4601', LOGBIRD_ALLOW_HTTP: '1' }).endpoint).toBe('http://logbird:4601');
});

it.each<[string, Record<string, string | undefined>]>([
  ['LOGBIRD_ENDPOINT', { LOGBIRD_ENDPOINT: undefined }],
  ['LOGBIRD_ENDPOINT', { LOGBIRD_ENDPOINT: 'secret-value' }],
  ['LOGBIRD_ENDPOINT', { LOGBIRD_ENDPOINT: 'http://secret-value.test' }],
  ['LOGBIRD_ENDPOINT', { LOGBIRD_ENDPOINT: 'https://user:secret-value@audit.example.test' }],
  ['LOGBIRD_READ_KEY', { LOGBIRD_READ_KEY: 'lb_ingest_secret-value' }],
  ['LOGBIRD_SCOPE', { LOGBIRD_SCOPE: undefined }],
  ['LOGBIRD_SCOPE', { LOGBIRD_SCOPE: '{secret-value' }],
  ['LOGBIRD_LINKS', { LOGBIRD_LINKS: '{"type":"secret-value"}' }],
  ['LOGBIRD_CHANGE_VALUES', { LOGBIRD_CHANGE_VALUES: 'secret-value' }],
])('names %s when it is wrong, without repeating the value', (name, change) => {
  const read = () => readConfig({ ...env, ...change });
  expect(read).toThrow(name);
  expect(read).not.toThrow(/secret-value/);
});
