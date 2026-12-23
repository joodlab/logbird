/** The application's side: its rates, its approval rule and its writes. Logbird has no part in any of these. */
export interface Change {
  rateId: string;
  price: number;
}
export type Refusal = 'approval_missing' | 'approval_rejected' | 'approval_for_another_change';

/** A database error raised before the transaction committed. */
class RateStoreTimeout extends Error {
  override readonly name = 'RateStoreTimeout';
  readonly code = 'ETIMEDOUT';
}

export class Hotel {
  readonly rates = new Map([
    ['rate-sea-view', { price: 180, version: 4 }],
    ['rate-suite', { price: 420, version: 9 }],
  ]);
  private readonly approvals = new Map<string, Change & { decision: 'approved' | 'rejected' }>();
  private timeouts = 1;

  /** Only a manager's own session reaches this. The agent has no way to call it. */
  decide(approvalId: string, change: Change, decision: 'approved' | 'rejected') {
    this.approvals.set(approvalId, { ...change, decision });
  }

  /** The rule itself: a write needs an approval for exactly this change. */
  refusal(change: Change, approvalId: string): Refusal | undefined {
    const approval = this.approvals.get(approvalId);
    if (!approval) return 'approval_missing';
    if (approval.decision !== 'approved') return 'approval_rejected';
    return approval.rateId === change.rateId && approval.price === change.price ? undefined : 'approval_for_another_change';
  }

  /** Checks the rule again next to the write. The first call times out before it commits. */
  async updateRate(change: Change, approvalId: string) {
    const refusal = this.refusal(change, approvalId);
    if (refusal) throw new Error(refusal);
    if (this.timeouts-- > 0) throw new RateStoreTimeout('the rate store did not answer');
    const before = this.rates.get(change.rateId);
    if (!before) throw new Error('unknown rate');
    const after = { price: change.price, version: before.version + 1 };
    this.rates.set(change.rateId, after);
    return { before, after, committedAt: new Date() };
  }
}
