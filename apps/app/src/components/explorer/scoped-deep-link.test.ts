import type { AuditEvent } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import { ApiRequestError } from '@/lib/api/errors';
import { deepLinkMatch, NOT_IN_HISTORY, scopedDeepLinkQuery } from './scoped-deep-link';

const event = (id: string) => ({ id }) as AuditEvent;

describe('scopedDeepLinkQuery', () => {
  it('is empty without a scope or an id: the project Explorer looks the event up by id', () => {
    expect(scopedDeepLinkQuery(undefined, 'evt_1')).toBe('');
    expect(scopedDeepLinkQuery('  ', 'evt_1')).toBe('');
    expect(scopedDeepLinkQuery('actor:u_1', undefined)).toBe('');
    expect(scopedDeepLinkQuery('actor:u_1', '')).toBe('');
  });

  it('combines the exact id with the locked filter as one group', () => {
    expect(scopedDeepLinkQuery('actor:u_1', 'evt_1')).toBe('actor:u_1 id:evt_1');
    expect(scopedDeepLinkQuery('actor:u_1 OR actor:u_2', 'evt_1')).toBe('(actor:u_1 OR actor:u_2) id:evt_1');
  });

  it('quotes an id the query language would otherwise read as syntax, so it cannot widen the scope', () => {
    expect(scopedDeepLinkQuery('actor:u_1', 'x OR y')).toBe('actor:u_1 id:"x OR y"');
    expect(scopedDeepLinkQuery('actor:u_1', 'a) OR (b')).toBe('actor:u_1 id:"a) OR (b"');
  });
});

describe('deepLinkMatch', () => {
  it('finds only the exact id across pages', () => {
    const pages = [{ data: [event('evt_10')] }, { data: [event('evt_1')] }];
    expect(deepLinkMatch(pages, 'evt_1')?.id).toBe('evt_1');
    expect(deepLinkMatch(pages, 'evt_')).toBeUndefined();
  });

  it('is undefined while unsettled or without an id', () => {
    expect(deepLinkMatch(undefined, 'evt_1')).toBeUndefined();
    expect(deepLinkMatch([{ data: [event('evt_1')] }], undefined)).toBeUndefined();
  });
});

describe('NOT_IN_HISTORY', () => {
  it('is a not-found the sheet renders as its distinct empty state', () => {
    expect(NOT_IN_HISTORY).toBeInstanceOf(ApiRequestError);
    expect(NOT_IN_HISTORY.status).toBe(404);
  });
});
