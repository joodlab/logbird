import { Logbird, type LogbirdError } from '@logbird/sdk';

const endpoint = process.env.LOGBIRD_ENDPOINT;
const apiKey = process.env.LOGBIRD_INGEST_KEY;
const enabled = Boolean(endpoint && apiKey);
if (!enabled) console.warn('Logbird is off: set LOGBIRD_ENDPOINT and LOGBIRD_INGEST_KEY to record events.');

/** Codes and counts only. An error or event object can hold what your users typed. */
export function reportAuditError({ code, status, count }: LogbirdError): void {
  console.error('Logbird', { code, status, count });
}

/** Call `await client.shutdown()` when the process stops, after the last request or job. */
export const client = new Logbird({
  endpoint,
  apiKey,
  enabled,
  defaults: { environment: process.env.NODE_ENV ?? 'development' },
  onError: reportAuditError,
  onDrop: (_event, { reason }) => console.error('Logbird dropped an event', { reason }),
});
