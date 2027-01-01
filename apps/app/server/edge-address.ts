import { BlockList, isIP } from 'node:net';

/**
 * `LOGBIRD_CLOUDFLARE_RANGES`: the CIDR ranges Cloudflare connects from, separated by commas or whitespace.
 * Empty means the check is off. A malformed entry throws, so a typo never narrows or widens the list silently.
 */
export function parseEdgeRanges(value: string | undefined): BlockList | undefined {
  const entries = (value ?? '').split(/[\s,]+/).filter(Boolean);
  if (entries.length === 0) return undefined;
  const ranges = new BlockList();
  for (const entry of entries) {
    const [address = '', prefix, ...rest] = entry.split('/');
    const family = isIP(address);
    const bits = family === 4 ? 32 : 128;
    // A prefix is required and /0 is refused: a bare address or "everything" is never a Cloudflare range.
    if (family === 0 || rest.length > 0 || !prefix || !/^\d+$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > bits) {
      throw new Error(`LOGBIRD_CLOUDFLARE_RANGES has an invalid range: ${entry}`);
    }
    ranges.addSubnet(address, Number(prefix), family === 4 ? 'ipv4' : 'ipv6');
  }
  return ranges;
}

/**
 * The X-Forwarded-For value the console sends upstream: the chain it received plus the address it received it from.
 *
 * Behind Cloudflare and a proxy that doesn't trust forwarded headers (Traefik's default, as on Coolify), that proxy
 * writes the Cloudflare edge address, which changes between requests from one visitor. With `ranges` set, when
 * the entry that proxy wrote (the last one) is inside them, the request came through Cloudflare, which overwrites
 * CF-Connecting-IP on every request it forwards, so that header replaces the chain. The upstream's hop count stays
 * the same. From any other sender, or without one valid address in the header, the chain is forwarded as before
 * and CF-Connecting-IP is ignored.
 *
 * Only safe when every request reaches the console through a proxy that overwrites X-Forwarded-For.
 */
export function forwardedChain(input: {
  forwardedFor: string | null;
  peer: string | undefined;
  connectingIp: string | null;
  ranges: BlockList | undefined;
}): string | undefined {
  const { forwardedFor, peer, connectingIp, ranges } = input;
  if (!peer) return undefined;
  const sender = forwardedFor?.split(',').at(-1)?.trim() ?? '';
  const visitor = connectingIp?.trim() ?? '';
  const senderFamily = isIP(sender);
  if (ranges && senderFamily !== 0 && isIP(visitor) !== 0 && ranges.check(sender, senderFamily === 4 ? 'ipv4' : 'ipv6')) {
    return `${visitor}, ${peer}`;
  }
  return forwardedFor ? `${forwardedFor}, ${peer}` : peer;
}
