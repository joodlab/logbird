import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'schema.prisma',
  datasource: { url: process.env.DATABASE_URL ?? '' },
  // The outbox table is created by SQL from @logbird/outbox. Without this, `prisma migrate dev` would drop it.
  experimental: { externalTables: true },
  tables: { external: ['public.logbird_outbox'] },
});
