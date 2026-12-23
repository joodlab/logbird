import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/main.ts';

/** Inside the package, so that generated code resolves the workspace's packages. `.tmp` is ignored by Git. */
const TEMPORARY = join(dirname(fileURLToPath(import.meta.url)), '..', '.tmp');

export type Files = Record<string, string>;
export function writeFiles(dir: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}
/** Its own workspace root, so that discovery stops there instead of reading this repository. */
export function project(files: Files): string {
  mkdirSync(TEMPORARY, { recursive: true });
  const dir = mkdtempSync(join(TEMPORARY, 'app-'));
  writeFiles(dir, { 'pnpm-workspace.yaml': 'packages:\n  - .\n', ...files });
  return dir;
}

export function run(dir: string, ...args: string[]) {
  let out = '';
  let error = '';
  const code = main(args, dir, { out: (text) => (out += text), error: (text) => (error += text) });
  return { code, out, error };
}
export function json<T>(dir: string, ...args: string[]): { code: number; report: T } {
  const { code, out, error } = run(dir, ...args, '--json');
  if (error) throw new Error(error);
  return { code, report: JSON.parse(out) as T };
}

/** A fictional booking service that does not use Logbird yet. */
export const BOOKINGS: Files = {
  'package.json': JSON.stringify({
    name: '@fictional/bookings',
    private: true,
    type: 'module',
    dependencies: { '@prisma/client': '7.10.1', bullmq: '6.7.14', hono: '4.13.26' },
    devDependencies: { vitest: '5.1.2' },
  }),
  'tsconfig.json': `{
  // Comments are allowed here.
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "types": ["node"],
    "paths": { "~/*": ["./src/*"] },
  },
  "include": ["src"],
}
`,
  '.env': 'LOGBIRD_INGEST_KEY=lb_live_doNotPrintThisValue123\nDATABASE_URL=postgresql://u:hidden-password@localhost/db\n',
  'prisma/schema.prisma': `generator client {
  provider = "prisma-client"
  output   = "../src/generated"
}
datasource db {
  provider = "postgresql"
}
enum BookingStatus {
  pending
  confirmed
  cancelled
}
model Booking {
  id         String        @id @default(cuid())
  status     BookingStatus @default(pending)
  guestId    String
  guest      Guest         @relation(fields: [guestId], references: [id])
  nights     RoomNight[]
  notes      String? // Free text, see https://example.com
  createdAt  DateTime      @default(now())
}
model Guest {
  id       String    @id @default(cuid())
  email    String    @unique
  loyalty  Int       @default(0)
  bookings Booking[]
}
model RoomNight {
  bookingId String
  date      DateTime
  rate      Decimal
  booking   Booking  @relation(fields: [bookingId], references: [id])

  @@id([bookingId, date])
}
model Session {
  id        String @id
  tokenHash String
}
`,
  'src/db.ts': `import { PrismaClient } from './generated/client';
export const db = new PrismaClient({} as never);
`,
  'src/bookings.ts': `import { Hono } from 'hono';
import { db } from '~/db';

export const bookings = new Hono();
bookings.get('/', async (c) => c.json(await db.booking.findMany()));
bookings.post('/', async (c) => {
  const booking = await db.booking.create({
    data: { guestId: 'guest_1', nights: { create: [{ date: new Date(), rate: 120 }] } },
  });
  return c.json(booking, 201);
});
bookings.post('/:id/cancel', async (c) => {
  await cancel(c.req.param('id'));
  return c.body(null, 204);
});
async function cancel(id: string) {
  await db.booking.update({ where: { id }, data: { status: 'cancelled' } });
}
`,
  'src/worker.ts': `import { Worker } from 'bullmq';
import { db } from './db';

export const start = () =>
  new Worker('guest-sync', async (job) => {
    await db.guest.update({ where: { id: job.data.guestId }, data: { loyalty: { increment: 1 } } });
  }, { connection: {} });
`,
  'src/index.ts': `import { Hono } from 'hono';
import { bookings } from './bookings';

export const app = new Hono();
app.post('/healthz', (c) => c.text('ok'));
app.route('/api/bookings', bookings);
`,
};
