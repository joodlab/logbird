import { eventDetailSchema, historyHorizonSchema, searchResponseSchema } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import { auditEvent, page, range } from './fixture';
import { isDetail, isHorizon, isPage } from './validate';

const detail = { event: auditEvent('a'), payload: '{}', parents: [auditEvent('b')], childCount: 0, operationSize: 1 };
const horizon = { retentionDays: 90, oldestEventAt: range.from };

describe('answers from Logbird', () => {
  it('accepts what packages/contracts describes', () => {
    expect(isPage(searchResponseSchema.parse(page(['a', 'b'])))).toBe(true);
    expect(isDetail(eventDetailSchema.parse(detail))).toBe(true);
    expect(isHorizon(historyHorizonSchema.parse(horizon))).toBe(true);
    expect(isHorizon(historyHorizonSchema.parse({ ...horizon, oldestEventAt: null }))).toBe(true);
  });

  it('refuses answers with a part missing', () => {
    const { actor: _actor, ...withoutActor } = auditEvent('a');
    expect(isPage({ ...page([]), data: [withoutActor] })).toBe(false);
    expect(isPage({ ...page([]), nextCursor: undefined })).toBe(false);
    expect(isPage({ ...page([]), total: '3' })).toBe(false);
    expect(isDetail({ ...detail, parents: null })).toBe(false);
    expect(isHorizon({ ...horizon, oldestEventAt: 'yesterday' })).toBe(false);
  });
});
