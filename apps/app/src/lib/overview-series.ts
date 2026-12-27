/**
 * The failure-rate change in percentage points: undefined (no badge) when the current period has no events, since there
 * is no rate to compare; null ("new") when only the previous period had none (#12).
 */
export function rateChange(rate: number, events: number, previousRate: number, previousEvents: number): number | null | undefined {
  if (events === 0) return undefined;
  return previousEvents > 0 ? rate - previousRate : null;
}
