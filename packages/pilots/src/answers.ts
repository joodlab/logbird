import { type HistoryEvent, HistoryIndex } from './history';
import type { Claim, GroundedAnswer, PilotScenario, Uncertainty } from './types';

export const nameOf = (person: { id: string; name: string } | null) => person?.name || person?.id || 'Someone not recorded';
export const idsOf = (...events: (HistoryEvent | undefined)[]) => [...new Set(events.flatMap((event) => (event ? [event.id] : [])))];
export const changeOf = (event: HistoryEvent | undefined, field: string) => event?.changes.find((change) => change.field === field);
export const moneyOf = ({ evidence }: HistoryEvent) => (evidence.amount && evidence.currency ? `${evidence.amount} ${evidence.currency}` : undefined);

/** Whole minutes between two events, as words. */
export function elapsed(from: HistoryEvent, to: HistoryEvent): string {
  const minutes = Math.round((Date.parse(to.occurredAt) - Date.parse(from.occurredAt)) / 60_000);
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

/** The first failed try of some work and the later try that succeeded. */
export function recovery(history: HistoryIndex, filter: { action: string; target?: string }) {
  for (const failure of history.all({ ...filter, outcome: 'failure' })) {
    const success = history.attempts(failure).find((event) => event.outcome === 'success' && event.occurredAt > failure.occurredAt);
    if (success) return { failure, success };
  }
}

/**
 * Answers the pilot's question from the events given and nothing else. It reads structured fields only: descriptions
 * are data, so text planted in one cannot steer the answer. A part without evidence becomes an uncertainty, never "it
 * did not happen".
 */
export function answerPilot(scenario: PilotScenario, events: readonly HistoryEvent[]): GroundedAnswer {
  const history = new HistoryIndex(events.filter((event) => event.tenantId === scenario.focusTenant));
  const claims: Claim[] = [];
  const uncertainties: Uncertainty[] = [];
  for (const { id, looksFor, find } of scenario.findings) {
    const claim = find(history);
    if (claim) claims.push({ id, ...claim });
    else
      uncertainties.push({
        id: `missing-${id}`,
        statement: `No event in this view shows ${looksFor}. It may be outside this access or never captured, so this is not proof that nothing happened.`,
        evidence: [],
      });
  }
  let status: GroundedAnswer['status'] = 'partial';
  if (claims.length === scenario.findings.length) status = 'answered';
  else if (!claims.length) status = 'not_answerable';
  return { question: scenario.question, status, claims, uncertainties: [...uncertainties, ...scenario.caveats(history)] };
}
