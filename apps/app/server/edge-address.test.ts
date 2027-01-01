/** Documentation addresses only: 198.51.100.0/24 and 2001:db8:1::/48 stand in for Cloudflare's ranges. */
import { describe, expect, it } from 'vitest';
import { forwardedChain, parseEdgeRanges } from './edge-address';

const ranges = parseEdgeRanges('198.51.100.0/24, 2001:db8:1::/48');
const proxy = '10.0.1.5';
const chain = (forwardedFor: string | null, connectingIp: string | null) => forwardedChain({ forwardedFor, peer: proxy, connectingIp, ranges });

describe('parseEdgeRanges', () => {
  it.each([undefined, '', '  ', ' , '])('is off for %j', (value) => {
    expect(parseEdgeRanges(value)).toBeUndefined();
  });

  it('accepts commas, spaces and new lines between ranges', () => {
    const list = parseEdgeRanges('198.51.100.0/24,203.0.113.0/25\n2001:db8:1::/48  2001:db8:2::/64');
    expect(list?.check('203.0.113.100', 'ipv4')).toBe(true);
    expect(list?.check('203.0.113.200', 'ipv4')).toBe(false);
    expect(list?.check('2001:db8:2::9', 'ipv6')).toBe(true);
  });

  it.each([
    '198.51.100.7',
    '198.51.100.0/33',
    '198.51.100.0/0',
    '::/0',
    '2001:db8::/129',
    '198.51.100.0/24/8',
    '198.51.100.0/',
    'cloudflare',
    '198.51.100.0/2x',
  ])('refuses %s', (entry) => {
    expect(() => parseEdgeRanges(`198.51.100.0/24, ${entry}`)).toThrow(`invalid range: ${entry}`);
  });
});

describe('forwardedChain', () => {
  it('without ranges, appends the peer and ignores CF-Connecting-IP', () => {
    const off = { peer: proxy, connectingIp: '203.0.113.9', ranges: undefined };
    expect(forwardedChain({ ...off, forwardedFor: '198.51.100.7' })).toBe('198.51.100.7, 10.0.1.5');
    expect(forwardedChain({ ...off, forwardedFor: null })).toBe('10.0.1.5');
  });

  it('from a Cloudflare address, the visitor address replaces the edge address', () => {
    expect(chain('198.51.100.7', '203.0.113.9')).toBe('203.0.113.9, 10.0.1.5');
    expect(chain('198.51.100.200', '203.0.113.9')).toBe('203.0.113.9, 10.0.1.5');
    expect(chain('2001:db8:1::44', '2001:db8:ffff::9')).toBe('2001:db8:ffff::9, 10.0.1.5');
    expect(chain('::ffff:198.51.100.7', '203.0.113.9')).toBe('203.0.113.9, 10.0.1.5');
  });

  it('judges the sender by the last entry, the one the proxy in front wrote', () => {
    expect(chain('192.0.2.50, 198.51.100.7', '203.0.113.9')).toBe('203.0.113.9, 10.0.1.5');
    // A visitor who writes a Cloudflare address first is still judged by the address the proxy saw.
    expect(chain('198.51.100.7, 192.0.2.50', '203.0.113.9')).toBe('198.51.100.7, 192.0.2.50, 10.0.1.5');
  });

  it('from any other sender, CF-Connecting-IP is ignored', () => {
    expect(chain('192.0.2.50', '203.0.113.9')).toBe('192.0.2.50, 10.0.1.5');
    expect(chain('2001:db8:2::44', '203.0.113.9')).toBe('2001:db8:2::44, 10.0.1.5');
    expect(chain(null, '203.0.113.9')).toBe('10.0.1.5');
    expect(chain('unknown', '203.0.113.9')).toBe('unknown, 10.0.1.5');
  });

  it.each([null, '', 'unknown', '203.0.113.9, 203.0.113.10', '203.0.113.9:443', '203.0.113.0/24'])(
    'from Cloudflare with CF-Connecting-IP %j, keeps the edge address',
    (connectingIp) => {
      expect(chain('198.51.100.7', connectingIp)).toBe('198.51.100.7, 10.0.1.5');
    },
  );

  it('adds nothing when the console does not know its peer', () => {
    expect(forwardedChain({ forwardedFor: '198.51.100.7', peer: undefined, connectingIp: '203.0.113.9', ranges })).toBeUndefined();
  });
});
