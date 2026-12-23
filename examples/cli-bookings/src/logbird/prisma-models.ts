import type { PrismaCapture } from '@logbird/prisma';
import privacy from './privacy.json' with { type: 'json' };

export interface ModelPrivacy {
  capture: string;
  primaryKey?: string | string[];
  fields?: Record<string, string>;
}

/**
 * Turns privacy.json into capture policies. Only fields classified `safe` are recorded. Fields that are personal,
 * secret, unclassified or not listed never reach an event. The primary key is always recorded, as the event's target.
 */
export function toPrismaModels(classified: Record<string, ModelPrivacy>): Record<string, PrismaCapture> {
  return Object.fromEntries(
    Object.entries(classified).map(([model, { capture, primaryKey, fields = {} }]): [string, PrismaCapture] => {
      const key = primaryKey === undefined ? {} : { primaryKey };
      if (capture === 'summary') return [model, { capture, ...key }];
      if (capture !== 'full') return [model, { capture: 'skip' }];
      const include = Object.keys(fields).filter((field) => fields[field] === 'safe');
      return [model, { capture, ...key, fields: { include } }];
    }),
  );
}

export const prismaModels = toPrismaModels(privacy.models);
