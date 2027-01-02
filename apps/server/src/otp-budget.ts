import { createHmac } from 'node:crypto';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import type Redis from 'ioredis';
import { env } from './env';
import { rateLimitStore } from './rate-limit';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
type Kind = 'send' | 'attempt';
type Window = { name: 'hour' | 'day'; ms: number; limit: number };

/**
 * Every better-auth email-OTP route, with the body field naming the address that receives or proves a code. A route
 * missing here would be an unbudgeted way to mail or guess codes, so otp-budget.test.ts compares this with the plugin.
 */
export const OTP_ROUTES: Record<string, { kind: Kind; field: 'email' | 'newEmail' }> = {
  '/email-otp/send-verification-otp': { kind: 'send', field: 'email' },
  '/email-otp/request-password-reset': { kind: 'send', field: 'email' },
  '/forget-password/email-otp': { kind: 'send', field: 'email' },
  '/email-otp/request-email-change': { kind: 'send', field: 'newEmail' },
  '/sign-in/email-otp': { kind: 'attempt', field: 'email' },
  '/email-otp/check-verification-otp': { kind: 'attempt', field: 'email' },
  '/email-otp/verify-email': { kind: 'attempt', field: 'email' },
  '/email-otp/reset-password': { kind: 'attempt', field: 'email' },
  '/email-otp/change-email': { kind: 'attempt', field: 'newEmail' },
};

// Fixed windows shared by all API replicas, charged in order. A window that refuses stops the charge, so a request the
// hour refused does not also spend the day. Returns {index of the refusing window or 0, its count}.
const script = `for i, key in ipairs(KEYS) do
  local n = redis.call('INCR', key)
  if n == 1 then redis.call('PEXPIRE', key, ARGV[2 * i - 1]) end
  if n > tonumber(ARGV[2 * i]) then return {i, n} end
end
return {0, 0}`;

/**
 * The mailbox a budget belongs to: case and a `+tag` do not make a new one, so `Ada+1@example.test` spends the budget of
 * `ada@example.test`. Provider-specific aliases (dots in the local part) are not folded.
 */
export function budgetAddress(email: string) {
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf('@');
  return at < 0 ? address : `${address.slice(0, at).split('+')[0]}${address.slice(at)}`;
}

const refusal = (c: Context, status: 400 | 415 | 429 | 503, code: string, message: string) =>
  // Logbird's error envelope, plus the top-level code and message the better-auth client reads from /api/auth answers.
  c.json({ error: { code, message }, code: code.toUpperCase(), message }, status);

/**
 * Per-address budgets for requesting and trying one-time codes (#154), next to the per-client limit in rate-limit.ts.
 * A client address cannot spend or escape them: the key is only a keyed hash of the address, so a botnet or a forged
 * X-Forwarded-For shares one budget per mailbox. The charge happens before anything is looked up, and the answer is
 * the same whether or not the address has an account, may sign up, or was ever sent a code.
 */
export function createOtpBudgets({
  store = rateLimitStore,
  prefix = env.BULLMQ_PREFIX,
  secret = env.BETTER_AUTH_SECRET,
  sendsPerHour = env.AUTH_OTP_SENDS_PER_ADDRESS_PER_HOUR,
  sendsPerDay = env.AUTH_OTP_SENDS_PER_ADDRESS_PER_DAY,
  attemptsPerHour = env.AUTH_OTP_ATTEMPTS_PER_ADDRESS_PER_HOUR,
  now = Date.now,
}: {
  store?: Pick<Redis, 'eval'>;
  prefix?: string;
  secret?: string;
  sendsPerHour?: number;
  sendsPerDay?: number;
  attemptsPerHour?: number;
  now?: () => number;
} = {}) {
  // Its own HMAC label: these keys cannot be joined with the sign-in audit's email hashes, and Redis never holds an address.
  const hashKey = createHmac('sha256', secret).update('logbird/otp-budget/v1').digest();
  const windows: Record<Kind, Window[]> = {
    send: [
      { name: 'hour', ms: HOUR_MS, limit: sendsPerHour },
      { name: 'day', ms: DAY_MS, limit: sendsPerDay },
    ],
    attempt: [{ name: 'hour', ms: HOUR_MS, limit: attemptsPerHour }],
  };
  return createMiddleware(async (c, next) => {
    const route = c.req.method === 'POST' ? OTP_ROUTES[c.req.path.replace(/^\/api\/auth/, '').replace(/\/+$/, '')] : undefined;
    if (!route) return next();
    // better-auth's router accepts only application/json. Refuse anything else before charging, so the address charged
    // is the one better-auth would read and a refused body spends nothing.
    if (!/^application\/([a-z0-9.+-]+\+)?json\s*(?:;|$)/i.test(c.req.header('content-type') ?? ''))
      return refusal(c, 415, 'unsupported_media_type', 'Send sign-in requests as application/json.');
    const body: unknown = await c.req.raw
      .clone()
      .json()
      .catch(() => null);
    const email = (body as Record<string, unknown> | null)?.[route.field];
    if (typeof email !== 'string' || !email.trim() || email.length > 254) return refusal(c, 400, 'invalid_email', 'Enter a valid email address.');
    const digest = createHmac('sha256', hashKey).update(budgetAddress(email)).digest('hex').slice(0, 32);
    const at = now();
    const charged = windows[route.kind];
    let refusedBy: Window | undefined;
    try {
      const [index, count] = (await store.eval(
        script,
        charged.length,
        ...charged.map((w) => `${prefix}:rate:otp:${route.kind}:${w.name}:${digest}:${Math.floor(at / w.ms)}`),
        ...charged.flatMap((w) => [w.ms, w.limit]),
      )) as [number, number];
      refusedBy = charged[Number(index) - 1];
      // Once per address and window, and never the address: a flood of refusals is not a flood of log lines.
      if (refusedBy && Number(count) === refusedBy.limit + 1)
        console.warn(JSON.stringify({ level: 'warn', event: 'auth.otp_budget_exceeded', kind: route.kind, window: refusedBy.name }));
    } catch {
      // Like the per-client auth limit, fail closed: without the store nothing bounds codes per mailbox.
      console.error(JSON.stringify({ level: 'error', event: 'rate_limit.storage_error' }));
      return refusal(c, 503, 'rate_limit_unavailable', 'Request protection unavailable. Retry shortly.');
    }
    if (!refusedBy) return next();
    const seconds = Math.max(1, Math.ceil(((Math.floor(at / refusedBy.ms) + 1) * refusedBy.ms - at) / 1000));
    c.header('Retry-After', String(seconds));
    const wait = seconds < 3600 ? `${Math.ceil(seconds / 60)} min` : `${Math.ceil(seconds / 3600)} h`;
    return refusal(
      c,
      429,
      'rate_limited',
      route.kind === 'send'
        ? `Too many codes were requested for this address. Try again in about ${wait}.`
        : `Too many codes were tried for this address. Try again in about ${wait}.`,
    );
  });
}
export const otpBudget = createOtpBudgets();
