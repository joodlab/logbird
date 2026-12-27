import type { Destination } from '@logbird/agents/links';
import type { InvestigatorOptions } from './investigator';
import { parseScope } from './scope';

export class ConfigError extends Error {}

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/** Reads the server's settings. Error messages name the variable and never repeat its value. */
export function readConfig(env: Record<string, string | undefined>): InvestigatorOptions {
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new ConfigError(`${name} is not set.`);
    return value;
  };
  const json = (name: string, value: string): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      throw new ConfigError(`${name} is not valid JSON.`);
    }
  };
  const flag = (name: string) => {
    const value = env[name]?.trim() || '0';
    if (value !== '0' && value !== '1') throw new ConfigError(`${name} must be 0 or 1.`);
    return value === '1';
  };

  const address = required('LOGBIRD_ENDPOINT');
  if (!URL.canParse(address)) throw new ConfigError('LOGBIRD_ENDPOINT is not a URL.');
  const endpoint = new URL(address);
  const plain = endpoint.protocol === 'http:' && (LOOPBACK.includes(endpoint.hostname) || flag('LOGBIRD_ALLOW_HTTP'));
  if (endpoint.protocol !== 'https:' && !plain)
    throw new ConfigError('LOGBIRD_ENDPOINT must use https. Set LOGBIRD_ALLOW_HTTP=1 only for a private network.');
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    throw new ConfigError('LOGBIRD_ENDPOINT must hold only a host and a path.');

  const readKey = required('LOGBIRD_READ_KEY');
  if (!/^(?:lb|tm)_read_/.test(readKey)) throw new ConfigError('LOGBIRD_READ_KEY must be a read key.');
  const scope = parseScope(json('LOGBIRD_SCOPE', required('LOGBIRD_SCOPE')));
  const links = env.LOGBIRD_LINKS?.trim() ? json('LOGBIRD_LINKS', env.LOGBIRD_LINKS) : [];
  if (!Array.isArray(links)) throw new ConfigError('LOGBIRD_LINKS must be a JSON list.');
  return {
    endpoint: `${endpoint.origin}${endpoint.pathname.replace(/\/+$/, '')}`,
    readKey,
    scope,
    links: links as Destination[],
    changeValues: flag('LOGBIRD_CHANGE_VALUES'),
  };
}
