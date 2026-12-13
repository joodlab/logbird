import { expect, it } from 'vitest';
import { serializeProject } from './serialize';

it('serializes the stored project update time with millisecond precision', () => {
  const project = serializeProject({
    id: 'qa-project',
    organizationId: 'qa-org',
    name: 'Beta',
    slug: 'alpha',
    description: null,
    retentionDays: 90,
    maintenanceGeneration: 0n,
    retentionReviewedAt: null,
    setupDismissedAt: null,
    setupCompletedAt: null,
    exportDeleteStartedAt: null,
    exportGeneration: 0,
    createdAt: new Date('2026-11-23T12:00:00.000Z'),
    updatedAt: new Date('2026-11-23T12:00:00.001Z'),
  });
  expect(project.updatedAt).toBe('2026-11-23T12:00:00.001Z');
});
