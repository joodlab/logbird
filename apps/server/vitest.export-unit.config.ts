import { defineConfig } from 'vitest/config';

// Pure regressions only (exports, failure HTTP mapping, source boundaries, the served OpenAPI document): no test-services.ts
// hooks, environment files or running backing services. openapi-servers.test.ts loads the app, whose Redis clients try a
// placeholder address when none is configured; nothing has to listen there.
export default defineConfig({
  test: {
    include: [
      'src/event-enrichment.test.ts',
      'src/geoip-diagnostics.test.ts',
      'src/export-stream.test.ts',
      'src/export-lifecycle.test.ts',
      'src/export-outcomes.test.ts',
      'src/export-manifest.test.ts',
      'src/delete-errors.test.ts',
      'src/ingest-receipt-errors.test.ts',
      'src/receipt-maintenance-boundary.test.ts',
      'src/immutable-ingest-receipt-errors.test.ts',
      '../worker/src/failed-repair-status.test.ts',
      '../worker/src/retention-sweep.test.ts',
      '../worker/src/receipt-index-compaction.test.ts',
      '../worker/src/receipt-index-scheduler.test.ts',
      'src/ingest-parse-isolation.test.ts',
      'src/immutable-ingest.test.ts',
      'src/legacy-sdk-011-fixture.test.ts',
      'src/ingest-storage-fault-fixture.test.ts',
      'src/metrics.test.ts',
      'src/slow-store.test.ts',
      'src/openapi-servers.test.ts',
      'src/webhook-window-migration.test.ts',
      'src/webhook-late-events.test.ts',
      'src/zip-archive.test.ts',
    ],
    maxWorkers: 1,
    fileParallelism: false,
  },
});
