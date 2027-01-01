import { randomBytes } from 'node:crypto';
import { auth } from '@logbird/auth';
import { Hono } from 'hono';
import { afterAll, expect, it, vi } from 'vitest';
import { budgetAddress, createOtpBudgets, OTP_ROUTES } from './otp-budget';
import { rateLimitStore } from './rate-limit';

afterAll(() => rateLimitStore.quit());

const HOUR = 3_600_000;
const send = '/api/auth/email-otp/send-verification-otp';
function fixture(evalScript: ReturnType<typeof vi.fn>) {
  const budgets = createOtpBudgets({
    store: { eval: evalScript as never },
    prefix: '{test}',
    secret: randomBytes(32).toString('hex'),
    sendsPerHour: 2,
    sendsPerDay: 5,
    attemptsPerHour: 3,
    now: () => 10 * HOUR + 60_000,
  });
  const reached = vi.fn();
  const app = new Hono().use('/api/auth/*', budgets).all('/api/auth/*', (c) => {
    reached();
    return c.json({ success: true });
  });
  const post = (path: string, body: unknown, contentType = 'application/json') =>
    app.request(path, { method: 'POST', headers: { 'content-type': contentType }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { post, reached };
}

it('covers every email-OTP route the installed better-auth plugin serves', async () => {
  const served = Object.values((await auth.$context).options.plugins?.find((plugin) => plugin.id === 'email-otp')?.endpoints ?? {})
    .map((endpoint) => (endpoint as { path?: string }).path)
    .filter((path): path is string => typeof path === 'string');
  expect(served.length).toBeGreaterThan(0);
  expect(Object.keys(OTP_ROUTES).sort()).toEqual([...new Set(served)].sort());
});

it('folds case, surrounding space and +tags into one mailbox, and nothing else', () => {
  expect(budgetAddress('  Ada+Promo+2@Example.TEST ')).toBe('ada@example.test');
  expect(budgetAddress('ada@example.test')).toBe('ada@example.test');
  expect(budgetAddress('a.da@example.test')).toBe('a.da@example.test');
  expect(budgetAddress('ada@other.example.test')).toBe('ada@other.example.test');
  expect(budgetAddress('no-at-sign+x')).toBe('no-at-sign+x');
});

it('charges hashed hour and day windows for sends and one hour window for attempts, never the address', async () => {
  const evalScript = vi.fn().mockResolvedValue([0, 0]);
  const { post, reached } = fixture(evalScript);
  expect((await post(send, { email: 'Ada+one@Example.test', type: 'sign-in' })).status).toBe(200);
  expect((await post(`${send}/`, { email: 'ada@example.test', type: 'forget-password' })).status).toBe(200);
  expect((await post('/api/auth/sign-in/email-otp', { email: 'ada@example.test', otp: '000000' })).status).toBe(200);
  expect((await post('/api/auth/email-otp/change-email', { email: 'other@example.test', newEmail: 'ADA@example.test', otp: '000000' })).status).toBe(
    200,
  );
  expect(reached).toHaveBeenCalledTimes(4);
  const [first, second, attempt, change] = evalScript.mock.calls.map((call) => call.slice(1));
  expect(first?.[0]).toBe(2);
  expect(first?.[1]).toMatch(/^\{test\}:rate:otp:send:hour:[0-9a-f]{32}:10$/);
  expect(first?.[2]).toMatch(/^\{test\}:rate:otp:send:day:[0-9a-f]{32}:0$/);
  expect(first?.slice(3)).toEqual([HOUR, 2, 24 * HOUR, 5]);
  // Same mailbox, whatever the case, tag, code purpose or trailing slash.
  expect(second).toEqual(first);
  expect(attempt?.[0]).toBe(1);
  expect(attempt?.[1]).toBe(String(first?.[1]).replace(':send:', ':attempt:'));
  expect(attempt?.slice(2)).toEqual([HOUR, 3]);
  expect(change).toEqual(attempt);
  expect(JSON.stringify(evalScript.mock.calls)).not.toMatch(/ada|example/i);
});

it('refuses with Retry-After to the end of the window that refused, and logs once without the address', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const evalScript = vi
      .fn()
      .mockResolvedValueOnce([1, 3])
      .mockResolvedValueOnce([1, 4])
      .mockResolvedValueOnce([2, 6])
      .mockResolvedValueOnce([1, 4]);
    const { post, reached } = fixture(evalScript);
    const hour = await post(send, { email: 'ada@example.test', type: 'sign-in' });
    expect(hour.status).toBe(429);
    expect(hour.headers.get('Retry-After')).toBe('3540');
    expect(await hour.json()).toEqual({
      error: { code: 'rate_limited', message: 'Too many codes were requested for this address. Try again in about 59 min.' },
      code: 'RATE_LIMITED',
      message: 'Too many codes were requested for this address. Try again in about 59 min.',
    });
    expect((await post(send, { email: 'ada@example.test', type: 'sign-in' })).status).toBe(429);
    const day = await post(send, { email: 'ada@example.test', type: 'sign-in' });
    expect(day.headers.get('Retry-After')).toBe(String(14 * 3600 - 60));
    expect(((await day.json()) as { message: string }).message).toBe('Too many codes were requested for this address. Try again in about 14 h.');
    const attempt = await post('/api/auth/sign-in/email-otp', { email: 'ada@example.test', otp: '000000' });
    expect(attempt.status).toBe(429);
    expect(((await attempt.json()) as { message: string }).message).toBe('Too many codes were tried for this address. Try again in about 59 min.');
    expect(reached).not.toHaveBeenCalled();
    // The first refusal of each window (count = limit + 1) is logged; the repeat is not.
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { level: 'warn', event: 'auth.otp_budget_exceeded', kind: 'send', window: 'hour' },
      { level: 'warn', event: 'auth.otp_budget_exceeded', kind: 'send', window: 'day' },
      { level: 'warn', event: 'auth.otp_budget_exceeded', kind: 'attempt', window: 'hour' },
    ]);
  } finally {
    warn.mockRestore();
  }
});

it('never lets a body reach better-auth that it could read as another address', async () => {
  const evalScript = vi.fn().mockResolvedValue([0, 0]);
  const { post, reached } = fixture(evalScript);
  // Valid JSON for one address, and a form body naming another.
  const smuggled = '{"email":"a@example.test","x":"&email=victim@example.test&type=sign-in&y="}';
  for (const type of [
    'application/x-www-form-urlencoded',
    'multipart/form-data; boundary=x',
    'application/jsonp',
    'application/json-seq',
    'text/plain',
    '',
  ]) {
    const response = await post(send, smuggled, type);
    expect(response.status).toBe(415);
    expect(((await response.json()) as { code: string }).code).toBe('UNSUPPORTED_MEDIA_TYPE');
  }
  for (const body of [
    'not json',
    '[]',
    'null',
    {},
    { email: 7 },
    { email: '  ' },
    { email: `${'a'.repeat(250)}@example.test` },
    { newEmail: 'a@example.test' },
  ]) {
    const response = await post(send, body);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe('INVALID_EMAIL');
  }
  expect(evalScript).not.toHaveBeenCalled();
  expect(reached).not.toHaveBeenCalled();
});

it('leaves other auth routes and methods alone, and fails closed when the store is down', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const evalScript = vi.fn().mockRejectedValue(new Error('offline'));
    const { post, reached } = fixture(evalScript);
    expect((await post('/api/auth/organization/invite-member', { email: 'ada@example.test' })).status).toBe(200);
    expect((await post('/api/auth/get-session', 'x', 'text/plain')).status).toBe(200);
    expect(evalScript).not.toHaveBeenCalled();
    expect(reached).toHaveBeenCalledTimes(2);
    const down = await post(send, { email: 'ada@example.test', type: 'sign-in' });
    expect(down.status).toBe(503);
    expect(((await down.json()) as { error: { code: string } }).error.code).toBe('rate_limit_unavailable');
    expect(reached).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(JSON.stringify({ level: 'error', event: 'rate_limit.storage_error' }));
  } finally {
    error.mockRestore();
  }
});
