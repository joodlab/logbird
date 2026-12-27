import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';
import { prismaAudit } from './logbird/prisma';

export const createDb = (connectionString: string) => new PrismaClient({ adapter: new PrismaPg({ connectionString }) }).$extends(prismaAudit);
export type Db = ReturnType<typeof createDb>;
