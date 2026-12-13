import { randomUUID } from 'node:crypto';
import { afterAll, expect, it, vi } from 'vitest';
import { BACKGROUND_RETENTION_CAPABILITY, prisma, registerServer, SERVER_HEARTBEAT_CAPABILITY, serversSupportAtFence } from './index';

afterAll(() => prisma.$disconnect());

it('serializes a joining server with the destructive retention fence across Postgres connections (#391)', async () => {
  const instance = randomUUID();
  let registration: Promise<void> | undefined;
  try {
    await prisma.$transaction(
      async (tx) => {
        await serversSupportAtFence(BACKGROUND_RETENTION_CAPABILITY, tx);
        registration = registerServer(instance, 'qa', [SERVER_HEARTBEAT_CAPABILITY]);
        // Observe the actual lock wait. A slow connection alone must not make the test pass.
        await vi.waitFor(
          async () => {
            const waiters = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
            expect(waiters.length).toBeGreaterThan(0);
          },
          { timeout: 3000 },
        );
        expect(await tx.serverHeartbeat.findUnique({ where: { instanceId: instance } })).toBeNull();
      },
      { isolationLevel: 'ReadCommitted' },
    );
    await registration;
    const next = await prisma.$transaction((tx) => serversSupportAtFence(BACKGROUND_RETENTION_CAPABILITY, tx));
    expect(next.capable).toBe(false);
    expect(next.missing).toBeGreaterThan(0);
    expect(await prisma.serverHeartbeat.findUnique({ where: { instanceId: instance } })).toMatchObject({ version: 'qa' });
  } finally {
    await registration?.catch(() => undefined);
    await prisma.serverHeartbeat.deleteMany({ where: { instanceId: instance } });
  }
});
