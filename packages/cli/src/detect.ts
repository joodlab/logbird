import { dependenciesOf, LOGBIRD_PACKAGES, type Package, schemaFiles, type Workspace } from './files.ts';

interface Framework {
  id: string;
  name: string;
  /** What the inventory reads for it. Null: its writes are not inventoried, and the report says so. */
  inventory: 'routes' | 'models' | 'workers' | null;
}
const FRAMEWORKS: readonly (Framework & { packages: string[] })[] = [
  { id: 'hono', name: 'Hono', inventory: 'routes', packages: ['hono'] },
  { id: 'prisma', name: 'Prisma', inventory: 'models', packages: ['@prisma/client', 'prisma'] },
  { id: 'bullmq', name: 'BullMQ', inventory: 'workers', packages: ['bullmq'] },
  { id: 'tanstack-start', name: 'TanStack Start', inventory: null, packages: ['@tanstack/react-start', '@tanstack/solid-start'] },
  { id: 'nuxt', name: 'Nuxt', inventory: null, packages: ['nuxt'] },
  { id: 'next', name: 'Next.js', inventory: null, packages: ['next'] },
  { id: 'express', name: 'Express', inventory: null, packages: ['express'] },
  { id: 'fastify', name: 'Fastify', inventory: null, packages: ['fastify'] },
  { id: 'koa', name: 'Koa', inventory: null, packages: ['koa'] },
  { id: 'nestjs', name: 'NestJS', inventory: null, packages: ['@nestjs/core'] },
  { id: 'trpc', name: 'tRPC', inventory: null, packages: ['@trpc/server'] },
  { id: 'drizzle', name: 'Drizzle', inventory: null, packages: ['drizzle-orm'] },
  {
    id: 'other-jobs',
    name: 'Other job runners',
    inventory: null,
    packages: ['bull', 'pg-boss', 'graphile-worker', 'agenda', 'node-cron', 'croner', 'inngest'],
  },
];

export interface App {
  package: Package;
  frameworks: Framework[];
  /** Workspace packages the application is built from, itself first. */
  parts: Package[];
  schema: string[];
}

const frameworksOf = (item: Package): Framework[] => {
  const dependencies = dependenciesOf(item.manifest);
  return FRAMEWORKS.filter(({ packages }) => packages.some((name) => Object.hasOwn(dependencies, name))).map(({ id, name, inventory }) => ({
    id,
    name,
    inventory,
  }));
};

function partsOf(app: Package, workspace: Workspace): Package[] {
  const byName = new Map(workspace.packages.map((item) => [item.name, item]));
  const parts = new Set([app]);
  for (const part of parts)
    for (const name of Object.keys(dependenciesOf(part.manifest))) {
      const linked = byName.get(name);
      if (linked && !LOGBIRD_PACKAGES.has(name)) parts.add(linked);
    }
  return [...parts];
}

/** An application and the workspace packages it depends on. A framework used by one of those packages counts for the application. */
export function describeApp(item: Package, workspace: Workspace): App {
  const parts = partsOf(item, workspace);
  const frameworks = new Map(parts.flatMap(frameworksOf).map((framework) => [framework.id, framework]));
  return { package: item, parts, frameworks: [...frameworks.values()], schema: parts.flatMap((part) => schemaFiles(part.dir)) };
}

/** The packages that run something: they use a framework, and no other package of the workspace is built from them. */
export function findApps(workspace: Workspace): App[] {
  const libraries = new Set(workspace.packages.flatMap((item) => partsOf(item, workspace).slice(1)));
  return workspace.packages
    .filter((item) => !libraries.has(item) && !LOGBIRD_PACKAGES.has(item.name))
    .map((item) => describeApp(item, workspace))
    .filter((app) => frameworksOf(app.package).length > 0);
}
