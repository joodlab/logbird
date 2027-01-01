import type { BlockList } from 'node:net';
import { defineEventHandler, proxyRequest } from 'nitro/h3';
import { forwardedChain, parseEdgeRanges } from './edge-address';
import { proxyDecision, referenceMethods, referenceStrippedHeaders } from './proxy-paths';
import { siteApiMethods, siteDecision, siteMethods } from './site-paths';

const consolePolicy =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'";

let edge: { value: string; ranges: BlockList | undefined } | undefined;
/** Read at runtime like the other settings, parsed once per value. A malformed list is reported and leaves the check off. */
function edgeRanges(): BlockList | undefined {
  const value = process.env.LOGBIRD_CLOUDFLARE_RANGES ?? '';
  if (edge?.value !== value) {
    edge = { value, ranges: undefined };
    try {
      edge.ranges = parseEdgeRanges(value);
    } catch (error) {
      console.error(`${(error as Error).message}. Client addresses from Cloudflare are not used until it is corrected.`);
    }
  }
  return edge.ranges;
}

export default defineEventHandler(async (event) => {
  const url = new URL(event.req.url);
  const decision = proxyDecision(url.pathname, event.req.method);
  const clientChain = () =>
    forwardedChain({
      forwardedFor: event.req.headers.get('x-forwarded-for'),
      peer: event.req.ip,
      connectingIp: event.req.headers.get('cf-connecting-ip'),
      ranges: edgeRanges(),
    });
  // Nitro applies route rules after middleware. Stage the console policy here so
  // a successful site response can keep its own page-specific script hashes.
  if (url.pathname !== '/docs' && !event.res.headers.has('content-security-policy')) {
    event.res.headers.set('content-security-policy', consolePolicy);
  }
  if (decision === 'console') {
    const site = process.env.LOGBIRD_SITE_URL;
    if (!site) return;
    // URL/FastURL normalize dot segments. Retain the incoming path for the site's ambiguity guard.
    const pathname = event.req.url.match(/^[^:]+:\/\/[^/?#]+([^?#]*)/)?.[1] || '/';
    const request = { pathname, method: event.req.method, cookie: event.req.headers.get('cookie') };
    // `/` depends on the session cookie (site when signed out, console when signed in): never cache one for the other.
    const cookieDependent = url.pathname === '/';
    if (cookieDependent) event.res.headers.append('vary', 'Cookie');
    if (siteDecision(request) !== 'site') {
      if (siteDecision({ ...request, method: 'GET' }) === 'site') {
        const methods = url.pathname.startsWith('/site-api/') ? siteApiMethods : siteMethods;
        return new Response(null, { status: 405, headers: { Allow: methods.join(', ') } });
      }
      return;
    }
    try {
      const target = new URL(site);
      target.pathname = url.pathname;
      target.search = url.search;
      const chain = clientChain();
      const response = await proxyRequest(event, target.href, {
        headers: chain ? { 'x-forwarded-for': chain } : undefined,
        filterHeaders: [...referenceStrippedHeaders],
        locationRewrite: false,
        timeout: 5000,
      });
      // A failing site never blocks sign-in: `/` falls back to the console. Elsewhere the site's own error response
      // (e.g. the form's JSON `waitlist_unavailable`, which the page turns into a mailto) reaches the browser as is.
      if (url.pathname === '/' && (response.status ?? 200) >= 500) {
        if (response.body instanceof ReadableStream) await response.body.cancel();
        return;
      }
      response.headers.delete('set-cookie');
      // Never reveal the private site address: an absolute redirect to it becomes a path on this origin.
      const location = response.headers.get('location');
      if (location?.startsWith(target.origin)) response.headers.set('location', location.slice(target.origin.length) || '/');
      // Nitro stages routeRules headers on event.res. H3 merges those OVER the returned proxy response, so remove
      // them only after a successful site response. The upstream owns all response policies, including its hashed CSP.
      for (const name of [...event.res.headers.keys()]) event.res.headers.delete(name);
      if (cookieDependent) response.headers.append('vary', 'Cookie');
      return response;
    } catch {
      if (url.pathname === '/') return;
      return new Response('Bad Gateway', { status: 502, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  }
  // The public API reference is read-only: other methods never reach the API listener.
  if (decision === 'method-not-allowed') return new Response(null, { status: 405, headers: { Allow: referenceMethods.join(', ') } });
  // Nitro is the only forwarding path, in `pnpm dev` too (there is no Vite proxy), so dev defaults to the local server;
  // built images default to the Compose service name. LOGBIRD_SERVER_URL overrides both.
  const fallback = import.meta.dev ? 'http://127.0.0.1:4601' : 'http://server:4601';
  const target = new URL(process.env.LOGBIRD_SERVER_URL || fallback);
  target.pathname = url.pathname;
  target.search = url.search;
  // The console is a trusted hop in front of the API: append the address it saw (browser or upstream proxy), as
  // a reverse proxy would (see edge-address.ts for the Cloudflare case). Only X-Forwarded-For: X-Forwarded-Proto/Host
  // from an outer proxy must survive.
  const chain = clientChain();
  // The API stores the client's User-Agent on audit events (as the SDK when X-Logbird-SDK is absent). Forward it
  // exactly, and an empty one when the client sent none: otherwise the fetch under proxyRequest adds its own
  // (`node`), and an event would claim a client that never sent it.
  const headers: Record<string, string> = { 'user-agent': event.req.headers.get('user-agent') ?? '' };
  if (chain) headers['x-forwarded-for'] = chain;
  return proxyRequest(event, target.href, {
    headers,
    // The reference is public: never pass the console session or an API key along with it.
    ...(decision === 'reference' ? { filterHeaders: [...referenceStrippedHeaders] } : {}),
  });
});
