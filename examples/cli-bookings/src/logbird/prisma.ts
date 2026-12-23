import { logbirdPrisma } from '@logbird/prisma';
import { client } from './client';
import { prismaModels } from './prisma-models';

/**
 * Extend the client your application uses: `new PrismaClient(…).$extends(prismaAudit)`. Wrap a request's writes in
 * `withPrismaAudit(c.var.audit, () => …)` to record who made them. Other writes name the system actor below.
 */
export const prismaAudit = logbirdPrisma({
  client,
  models: prismaModels,
  defaultCapture: { capture: 'skip' },
  systemActor: { type: 'system', id: '@logbird/example-cli-bookings' },
  onError: () => console.error('Logbird could not record a Prisma write'),
});
