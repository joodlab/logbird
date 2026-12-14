import type { fieldsResponseSchema } from '@logbird/contracts';
import type { z } from 'zod';
import { formatPercent } from './format';

type Fields = z.infer<typeof fieldsResponseSchema>;

/** Rare values and occasional gaps would otherwise round to the same labels as none or all. */
export function coverageLabel(share: number) {
  if (share > 0 && share < 0.001) return '<0.1%';
  if (share > 0.999 && share < 1) return '>99.9%';
  return formatPercent(Math.min(1, share));
}

export function fieldCoverage(fields: Fields | undefined) {
  // Older servers reported the stored timestamp (including receive-time fallbacks) for both time keys.
  const rows = fields?.eventCount === 0 ? [] : (fields?.data ?? []).filter((f) => f.key !== 'occurredAt' || fields?.eventCount !== undefined);
  const shares = new Map(rows.map((f) => [f.key, Math.min(1, f.coverage)]));
  const operation = shares.get('operation');
  const request = shares.get('request');
  const lowerBound = fields?.operationOrRequestCoverage === undefined && !!operation && !!request;
  if (rows.length && (fields?.operationOrRequestCoverage !== undefined || operation !== undefined || request !== undefined))
    shares.set('context.operationId', fields?.operationOrRequestCoverage ?? Math.max(operation ?? 0, request ?? 0));
  return { rows, shares, lowerBound };
}
