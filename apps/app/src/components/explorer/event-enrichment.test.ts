import { describe, expect, it } from 'vitest';
import { clientLine, countryName, listedAttributes, locationLine, nativeClient } from './event-enrichment';

describe('clientLine', () => {
  it('keeps the exact stored strings in filters while trimming their labels', () => {
    expect(clientLine({ userAgent: '', client: { browser: { name: ' Chrome ' }, os: { name: ' Windows' }, device: 'desktop ' } })).toEqual({
      value: 'Chrome · Windows · desktop',
      term: 'client.browser:" Chrome " client.os:" Windows" client.device:"desktop "',
    });
    expect(locationLine({ geo: { region: ' Bavaria ', city: 'Munich ' } })).toEqual({
      value: 'Bavaria · Munich',
      term: 'geo.region:" Bavaria " geo.city:"Munich "',
    });
  });

  it('reads browser, OS and device, and filters by their filterable parts', () => {
    const line = clientLine({
      userAgent: 'Mozilla/5.0',
      client: { browser: { name: 'Chrome', version: '131.0.0.0' }, os: { name: 'Windows' }, device: 'desktop' },
    });
    expect(line).toEqual({
      value: 'Chrome 131.0.0.0 · Windows · desktop',
      term: 'client.browser:Chrome client.os:Windows client.device:desktop',
    });
  });

  it('hides a lone unknown device, and keeps it beside a parsed browser or OS', () => {
    expect(clientLine({ userAgent: 'x'.repeat(40), client: { device: 'unknown' } })).toEqual({ value: '', term: '' });
    expect(clientLine({ userAgent: '', client: { os: { name: 'Linux' }, device: 'unknown' } })).toEqual({
      value: 'Linux · unknown',
      term: 'client.os:Linux client.device:unknown',
    });
  });

  it('names a native app or HTTP library from the user agent when no browser was parsed', () => {
    expect(
      clientLine({ userAgent: 'Hotelier/4.2.1 (iPhone; iOS 17.4; Scale/3.00)', client: { os: { name: 'iOS', version: '17.4' }, device: 'mobile' } }),
    ).toEqual({
      value: 'Hotelier 4.2.1 (app) · iOS 17.4 · mobile',
      term: 'client.os:iOS client.device:mobile',
    });
    expect(clientLine({ userAgent: 'okhttp/4.12.0', client: { device: 'unknown' } })).toEqual({ value: 'via okhttp 4.12.0', term: '' });
  });

  it('quotes values with spaces and reads nothing without a client', () => {
    expect(clientLine({ userAgent: '', client: { browser: { name: 'Mobile Safari' } } }).term).toBe('client.browser:"Mobile Safari"');
    expect(clientLine({ userAgent: '' })).toEqual({ value: '', term: '' });
  });
});

describe('nativeClient', () => {
  it('leaves browsers to the server and tells apps from HTTP libraries', () => {
    expect(nativeClient('Mozilla/5.0 (Windows NT 10.0)')).toBeNull();
    expect(nativeClient('not a product')).toBeNull();
    expect(nativeClient('Dalvik/2.1.0 (Linux; U; Android 14)')).toEqual({ name: 'Dalvik', version: '2.1.0', library: true });
    expect(nativeClient('Booking/7 CFNetwork/1494 Darwin/23.4.0')).toEqual({ name: 'Booking', version: '7', library: false });
  });
});

describe('locationLine', () => {
  it('names the country beside its code and filters by every part', () => {
    expect(locationLine({ geo: { country: 'DE', region: 'Bavaria', city: 'Munich' } })).toEqual({
      value: 'Germany (DE) · Bavaria · Munich',
      term: 'geo.country:DE geo.region:Bavaria geo.city:Munich',
    });
    expect(locationLine({ geo: { city: 'Rio de Janeiro' } }).term).toBe('geo.city:"Rio de Janeiro"');
    expect(locationLine({})).toEqual({ value: '', term: '' });
  });

  it('keeps a code no name is known for', () => {
    expect(countryName('XZ')).toBeNull();
    expect(countryName('de')).toBeNull();
    expect(locationLine({ geo: { country: 'XZ' } }).value).toBe('XZ');
  });
});

describe('listedAttributes', () => {
  it('keeps values that do not appear in the rendered rows', () => {
    const attributes = {
      'context.client.browser.version': '31',
      'context.client.device': 'unknown',
      'context.geo.region': '  ',
    };
    const context = { client: { browser: { version: '31' }, device: 'unknown' }, geo: { region: '  ' } };
    expect(listedAttributes(attributes, context)).toEqual({ entries: Object.entries(attributes), hidden: 0 });
  });

  const ctx = { client: { browser: { name: 'Chrome' }, device: 'desktop' }, geo: { country: 'FR', city: 'Paris' } };

  it('leaves out sender attributes the Client and Location rows already show, sorted', () => {
    const { entries, hidden } = listedAttributes(
      {
        'context.geo.city': 'Paris',
        'context.client.browser.name': 'Chrome',
        'context.client.device': 'desktop',
        'context.client.channel': 'kiosk',
        'context.geo.siteCode': 'PAR-1',
        plan: 'pro',
      },
      ctx,
    );
    expect(hidden).toBe(3);
    expect(entries).toEqual([
      ['context.client.channel', 'kiosk'],
      ['context.geo.siteCode', 'PAR-1'],
      ['plan', 'pro'],
    ]);
  });

  it('keeps a value the rows do not show, and the same path in another letter case', () => {
    const { entries, hidden } = listedAttributes({ 'context.geo.country': 'fr', 'Context.Geo.city': 'Paris', 'context.geo.region': 'IDF' }, ctx);
    expect(hidden).toBe(0);
    expect(entries.map(([key]) => key)).toEqual(['Context.Geo.city', 'context.geo.country', 'context.geo.region']);
  });
});
