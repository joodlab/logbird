import { randomUUID } from 'node:crypto';
import { prisma } from '@logbird/database';
import { Hono } from 'hono';
import { afterAll, expect, it } from 'vitest';

// Read at module load: small budgets, restricted signup, one trusted proxy hop and a per-client limit out of the way.
process.env.AUTH_SIGNUP = 'restricted';
process.env.AUTH_SIGNUP_DOMAINS = 'approved.logbird.test';
process.env.AUTH_OTP_SENDS_PER_ADDRESS_PER_HOUR = '3';
process.env.AUTH_OTP_SENDS_PER_ADDRESS_PER_DAY = '4';
process.env.AUTH_OTP_ATTEMPTS_PER_ADDRESS_PER_HOUR = '4';
process.env.AUTH_RATE_LIMIT_PER_MINUTE = '1000';
process.env.TRUST_PROXY = '1';
const { app } = await import('./app');
const { createOtpBudgets } = await import('./otp-budget');
const { rateLimitStore } = await import('./rate-limit');
const { env } = await import('./env');

const run = randomUUID().slice(0, 8);
const address = (label: string, domain = 'approved.logbird.test') => `${label}-${run}@${domain}`;
const mailpit = process.env.MAILPIT_URL || 'http://127.0.0.1:8025';
const orgIds: string[] = [];
let client = 0;

/** Every request arrives from a new client: a new socket peer, a new proxy-written address and a forged left entry. */
function request(path: string, body: unknown, cookie = '') {
  client++;
  return app.request(
    path,
    {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'application/json',
        Origin: process.env.APP_URL ?? 'http://localhost:4600',
        'X-Forwarded-For': `203.0.113.${client % 250}, 198.51.100.${client % 250}`,
      },
      body: JSON.stringify(body),
    },
    { incoming: { socket: { remoteAddress: `192.0.2.${client % 250}` } } },
  );
}
const sendCode = (email: string, type = 'sign-in') => request('/api/auth/email-otp/send-verification-otp', { email, type });
const signIn = (email: string, otp: string) => request('/api/auth/sign-in/email-otp', { email, otp });
const summary = async (response: Response) => ({
  status: response.status,
  retryAfter: response.headers.has('Retry-After'),
  body: response.status === 429 ? await response.json() : undefined,
});

async function mailTo(email: string) {
  const box = (await (await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}&limit=50`)).json()) as {
    messages: { ID: string }[];
  };
  return box.messages;
}
/** Waits for `count` messages, then a little longer so a message that should not exist would have arrived. */
async function mailCount(email: string, count: number) {
  const deadline = Date.now() + 4000;
  while ((await mailTo(email)).length < count && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
  await new Promise((resolve) => setTimeout(resolve, 700));
  return (await mailTo(email)).length;
}
async function newestCode(email: string) {
  const [newest] = await mailTo(email);
  if (!newest) throw new Error('No sign-in code arrived');
  const message = (await (await fetch(`${mailpit}/api/v1/message/${newest.ID}`)).json()) as { Text: string };
  return message.Text.match(/\b\d{6}\b/)?.[0] ?? '';
}
const wrong = (code: string) => (code === '000000' ? '000001' : '000000');

afterAll(async () => {
  // Only this run's fixtures and this file's limiter namespace.
  const owned = await rateLimitStore.keys(`${env.BULLMQ_PREFIX}:rate:*`);
  if (owned.length) await rateLimitStore.del(...owned);
  await prisma.verification.deleteMany({ where: { identifier: { contains: `-${run}@` } } });
  await prisma.invitation.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
  const users = (await prisma.user.findMany({ where: { email: { contains: `-${run}@` } }, select: { id: true } })).map((user) => user.id);
  await prisma.session.deleteMany({ where: { userId: { in: users } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  for (const label of ['owner', 'member', 'stranger', 'invited', 'guess', 'other'])
    for (const message of [...(await mailTo(address(label))), ...(await mailTo(address(label, 'outsider.logbird.test')))])
      await fetch(`${mailpit}/api/v1/messages`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ IDs: [message.ID] }),
      });
  await rateLimitStore.quit();
  await prisma.$disconnect();
});

it('real services: one mailbox gets a bounded number of codes whoever asks, and the answer reveals nothing about it', async () => {
  const owner = address('owner');
  const member = address('member', 'outsider.logbird.test');
  const stranger = address('stranger', 'outsider.logbird.test');
  await prisma.user.create({ data: { id: `otp-${run}-member`, name: 'Fictional member', email: member, emailVerified: true } });

  // Three different clients each get a code for the approved address; the fourth client is refused, and so is every
  // spelling of the same mailbox and every other purpose a code can be requested for.
  const admitted = [await sendCode(owner), await sendCode(owner.toUpperCase()), await sendCode(owner.replace('@', '+tag@'))];
  expect(admitted.map((response) => response.status)).toEqual([200, 200, 200]);
  const refused = await summary(await sendCode(owner));
  expect(refused.status).toBe(429);
  expect(refused.retryAfter).toBe(true);
  expect(refused.body).toMatchObject({ error: { code: 'rate_limited' }, code: 'RATE_LIMITED' });
  expect((await sendCode(` ${owner.replace('@', '+other@')}`)).status).toBe(429);
  expect((await sendCode(owner, 'forget-password')).status).toBe(429);
  expect((await request('/api/auth/email-otp/request-password-reset', { email: owner })).status).toBe(429);
  expect((await request('/api/auth/forget-password/email-otp/', { email: owner })).status).toBe(429);
  // No spelling of the route reaches better-auth past the budget: it is either refused or not a route at all.
  for (const path of [
    '//email-otp/send-verification-otp',
    '/Email-OTP/send-verification-otp',
    '/email-otp/send-verification%2Dotp',
    '/x/../email-otp/send-verification-otp',
    '/email-otp/send-verification-otp//?a=1',
  ])
    expect([404, 429]).toContain((await request(`/api/auth${path}`, { email: owner, type: 'sign-in' })).status);
  expect((await mailCount(owner, 2)) + (await mailCount(owner.replace('@', '+tag@'), 1))).toBe(3);

  // An existing account outside the approved domains and a stranger who may not sign up walk the same sequence with
  // byte-identical refusals. The stranger is never mailed, before or after the budget runs out.
  const sequence = async (email: string) => {
    const seen = [];
    for (let i = 0; i < 5; i++) seen.push(await summary(await sendCode(email)));
    return seen.map((entry) => ({ ...entry, body: entry.body && { ...entry.body, message: '', error: { ...entry.body.error, message: '' } } }));
  };
  const known = await sequence(member);
  expect(known.map((entry) => entry.status)).toEqual([200, 200, 200, 429, 429]);
  expect(await sequence(stranger)).toEqual(known);
  expect(await mailCount(member, 3)).toBe(3);
  expect(await mailCount(stranger, 0)).toBe(0);
  expect(await prisma.user.count({ where: { email: stranger } })).toBe(0);

  // Nothing stored under the limiter prefix names an address; a different mailbox has its own budget.
  const keys = await rateLimitStore.keys(`${env.BULLMQ_PREFIX}:rate:otp:*`);
  expect(keys.length).toBeGreaterThan(0);
  expect(keys.join('\n')).not.toMatch(new RegExp(`${run}|logbird\\.test|owner|member|stranger`, 'i'));
  expect((await sendCode(address('other'))).status).toBe(200);
});

it('real services: an invited address signs in within its budget, and guesses at one mailbox are bounded across clients', async () => {
  // A pending invitation admits an address under restricted signup; its code still works after other refusals.
  const owner = await prisma.user.create({
    data: { id: `otp-${run}-inviter`, name: 'Fictional inviter', email: address('inviter'), emailVerified: true },
  });
  const org = await prisma.organization.create({
    data: { id: `otp-${run}`, name: 'Fictional budget org', slug: `otp-${run}`, createdAt: new Date() },
  });
  orgIds.push(org.id);
  const invited = address('invited', 'outsider.logbird.test');
  await prisma.invitation.create({
    data: { id: `otp-${run}-invite`, organizationId: org.id, email: invited, inviterId: owner.id, expiresAt: new Date(Date.now() + 3_600_000) },
  });
  expect((await sendCode(invited)).status).toBe(200);
  expect(await mailCount(invited, 1)).toBe(1);
  const joined = await signIn(invited, await newestCode(invited));
  expect(joined.status).toBe(200);
  expect(await prisma.user.count({ where: { email: invited } })).toBe(1);

  // Four tries per hour at one mailbox, each from a different client: two wrong codes, the third wrong code locks the
  // code itself (better-auth), the fourth is still answered by better-auth, and after that the budget answers.
  const guess = address('guess');
  expect((await sendCode(guess)).status).toBe(200);
  expect(await mailCount(guess, 1)).toBe(1);
  const code = await newestCode(guess);
  const tries = [];
  for (let i = 0; i < 4; i++) tries.push((await signIn(guess, wrong(code))).status);
  expect(tries).toEqual([400, 400, 400, 403]);
  // A fresh code does not buy more tries: even the right code is refused until the hour ends, for every OTP route.
  expect((await sendCode(guess)).status).toBe(200);
  expect(await mailCount(guess, 2)).toBe(2);
  const fresh = await newestCode(guess);
  const locked = await signIn(guess.toUpperCase(), fresh);
  expect(locked.status).toBe(429);
  expect(((await locked.json()) as { message: string }).message).toMatch(/^Too many codes were tried for this address\./);
  expect((await request('/api/auth/email-otp/check-verification-otp', { email: guess, type: 'sign-in', otp: fresh })).status).toBe(429);
  expect((await request('/api/auth/email-otp/verify-email', { email: guess, otp: fresh })).status).toBe(429);
  expect(await prisma.session.count({ where: { user: { email: guess } } })).toBe(0);
  // A form body is not read as another address.
  const form = await app.request('/api/auth/sign-in/email-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: process.env.APP_URL ?? 'http://localhost:4600' },
    body: new URLSearchParams({ email: guess, otp: fresh }),
  });
  expect(form.status).toBe(415);
});

it('real Redis: two replicas racing for one mailbox admit exactly the budget, and the window ends', async () => {
  let time = Date.UTC(2027, 0, 2, 10, 59, 30);
  const replica = () => {
    const budgets = createOtpBudgets({
      prefix: `${env.BULLMQ_PREFIX}:replicas:${run}`,
      sendsPerHour: 5,
      sendsPerDay: 7,
      attemptsPerHour: 5,
      now: () => time,
    });
    return new Hono().use('/api/auth/*', budgets).post('/api/auth/*', (c) => c.json({ success: true }));
  };
  const replicas = [replica(), replica()];
  const race = (email: string) =>
    Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        replicas[i % 2]?.request('/api/auth/email-otp/send-verification-otp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: i % 3 ? email : email.toUpperCase(), type: 'sign-in' }),
        }),
      ),
    );
  const statuses = async (email: string) => (await race(email)).map((response) => response?.status).sort();
  const raced = address('raced');
  expect(await statuses(raced)).toEqual([...Array(5).fill(200), ...Array(35).fill(429)]);
  const refused = await replicas[0]?.request('/api/auth/email-otp/send-verification-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: raced, type: 'sign-in' }),
  });
  expect(refused?.headers.get('Retry-After')).toBe('30');
  // The next hour admits again, but only what the day has left: 7 a day, 5 already sent.
  time += 31_000;
  expect(await statuses(raced)).toEqual([...Array(2).fill(200), ...Array(38).fill(429)]);
  // Refused requests never extended a window: every key expires on its own.
  const keys = await rateLimitStore.keys(`${env.BULLMQ_PREFIX}:replicas:${run}:rate:otp:*`);
  expect(keys.length).toBe(3);
  for (const key of keys) {
    const ttl = await rateLimitStore.pttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(key.includes(':day:') ? 86_400_000 : 3_600_000);
  }
});
