import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { ACCOUNT_DELETION_CODE_TTL_SECONDS } from '@logbird/contracts';
import { prisma } from '@logbird/database';
import { clientIp } from '@logbird/email';
import { sendAccountDeleted, sendSignInCode } from '@logbird/email/send';

/** Wrong guesses a code survives. With one code a minute at most, guessing six digits stays hopeless. */
const MAX_ATTEMPTS = 5;
const RESEND_AFTER_MS = 60_000;

type AccountUser = { id: string; email: string };

const identifier = (userId: string) => `account-deletion:${userId}`;
/** Every `verification` row that belongs to the account: its deletion code and better-auth's `<type>-otp-<email>` codes. */
export const accountVerificationIdentifiers = (user: AccountUser) => [
  identifier(user.id),
  ...['sign-in', 'email-verification', 'forget-password', 'change-email'].map((type) => `${type}-otp-${user.email}`),
];
/** Bound to the address too: a code stops working if the account's email changes. */
function digest(user: AccountUser, code: string) {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error('BETTER_AUTH_SECRET is not configured');
  return createHmac('sha256', secret).update(`account-deletion:${user.id}:${user.email}:${code}`).digest('hex');
}

export type IssuedCode = { sent: true; expiresAt: Date } | { sent: false; retryAfterSeconds: number };

/** Emails a new deletion code, replacing the previous one. At most one a minute. Throws when it cannot be sent. */
export async function issueAccountDeletionCode(user: AccountUser, request: { ip?: string; userAgent?: string }): Promise<IssuedCode> {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const requestedAt = new Date();
  const expiresAt = new Date(requestedAt.getTime() + ACCOUNT_DELETION_CODE_TTL_SECONDS * 1000);
  const id = randomUUID();
  const wait = await prisma.$transaction(async (tx) => {
    // Two requests at once must not both send.
    await tx.$queryRaw`SELECT id FROM "user" WHERE id=${user.id} FOR UPDATE`;
    const last = await tx.verification.findFirst({ where: { identifier: identifier(user.id) }, orderBy: { createdAt: 'desc' } });
    const left = last ? last.createdAt.getTime() + RESEND_AFTER_MS - requestedAt.getTime() : 0;
    if (left > 0) return left;
    await tx.verification.deleteMany({ where: { identifier: identifier(user.id) } });
    await tx.verification.create({
      data: { id, identifier: identifier(user.id), value: `${digest(user, code)}:0`, expiresAt, createdAt: requestedAt },
    });
    return 0;
  });
  if (wait > 0) return { sent: false, retryAfterSeconds: Math.ceil(wait / 1000) };
  try {
    await sendSignInCode({
      email: user.email,
      code,
      purpose: 'account-deletion',
      expiresInMinutes: ACCOUNT_DELETION_CODE_TTL_SECONDS / 60,
      requestedAt,
      userAgent: request.userAgent || undefined,
      ip: clientIp(request.ip),
    });
  } catch (error) {
    // Nobody received it: let the person ask again at once.
    await prisma.verification.deleteMany({ where: { id } });
    throw error;
  }
  return { sent: true, expiresAt };
}

/** Checks a code and counts a wrong guess. A right code stays valid until it expires or the account is deleted. */
export async function checkAccountDeletionCode(user: AccountUser, code: string) {
  return prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string; value: string }[]>`SELECT id, value FROM verification
      WHERE identifier=${identifier(user.id)} AND "expiresAt">${new Date()} ORDER BY "createdAt" DESC LIMIT 1 FOR UPDATE`;
    if (!row) return false;
    const [stored = '', attempts = '0'] = row.value.split(':');
    if (Number(attempts) >= MAX_ATTEMPTS) return false;
    const expected = Buffer.from(stored, 'hex');
    const given = Buffer.from(digest(user, code), 'hex');
    if (expected.length === given.length && timingSafeEqual(expected, given)) return true;
    await tx.verification.update({ where: { id: row.id }, data: { value: `${stored}:${Number(attempts) + 1}` } });
    return false;
  });
}

/** The account is already gone, so a failed email is logged and never reported as a failed deletion. */
export async function notifyAccountDeleted(email: string, deletedAt: Date) {
  try {
    await sendAccountDeleted({ email, deletedAt });
  } catch {
    console.error(JSON.stringify({ level: 'error', event: 'email.failed', kind: 'account-deleted' }));
  }
}
