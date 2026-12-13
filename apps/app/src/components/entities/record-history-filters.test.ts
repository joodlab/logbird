import type { AuditEvent } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import { historyTenants } from './record-history-filters';

const row = (id: string, name = '') => ({ tenant: { id, name } }) as Pick<AuditEvent, 'tenant'>;

describe('historyTenants (#407)', () => {
  it('keeps the chosen tenant offered when the facet failed and the rows name only it', () => {
    // The facet failed and the history is filtered to biz_7: its rows are all biz_7's.
    expect(historyTenants([], [row('biz_7', 'Sunrise')], 'biz_7')).toEqual([{ id: 'biz_7', name: 'Sunrise', showId: false }]);
    // Not even a loaded row names it (an empty filtered history): offered by its id.
    expect(historyTenants([], [], 'biz_7')).toEqual([{ id: 'biz_7', name: 'biz_7', showId: false }]);
  });

  it('merges facet values with tenants only the loaded rows name, and shows ids for shared names', () => {
    const tenants = historyTenants([{ value: 'biz_1', label: 'Sunrise' }], [row('biz_2', 'Sunrise'), row('biz_1', 'Other label')]);
    expect(tenants).toEqual([
      { id: 'biz_1', name: 'Sunrise', showId: true },
      { id: 'biz_2', name: 'Sunrise', showId: true },
    ]);
  });
});
