// @vitest-environment happy-dom
import type { CustomerPolicy } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import { toPolicy, toRows } from './support-settings-dialog';

const policy: CustomerPolicy = {
  actions: [
    {
      action: 'booking.update',
      label: 'Your booking was changed',
      fields: [
        { field: 'guests', label: 'Number of guests', show: 'number' },
        { field: 'status', label: 'Status', show: { confirmed: 'Confirmed', cancelled: 'Cancelled' } },
      ],
    },
    { action: 'booking.cancel', label: 'Your booking was cancelled', fields: [] },
  ],
};

describe('the customer wording form', () => {
  it('saves a policy it loaded unchanged', () => {
    expect(toPolicy(toRows(policy))).toEqual(policy);
  });

  it('gives every row its own key', () => {
    const rows = toRows(policy);
    const keys = rows.flatMap((row) => [row.key, ...row.fields.flatMap((field) => [field.key, ...field.values.map((value) => value.key)])]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('refuses a row that is not filled in', () => {
    const rows = toRows(policy);
    expect(toPolicy([...rows, { key: -1, action: 'booking.move', label: ' ', fields: [] }])).toBeNull();
    expect(toPolicy([{ ...rows[0], fields: [{ key: -2, field: '', label: 'Guests', show: 'number', values: [] }] }] as typeof rows)).toBeNull();
  });

  it('refuses an action or a stored value that is named twice', () => {
    const [first] = toRows(policy);
    if (!first) throw new Error('no rows');
    expect(toPolicy([first, { ...first, key: -1 }])).toBeNull();
    const status = first.fields[1];
    if (!status) throw new Error('no status field');
    const twice = { ...status, values: [...status.values, { key: -3, value: 'confirmed', label: 'Booked' }] };
    expect(toPolicy([{ ...first, fields: [twice] }])).toBeNull();
  });

  it('shows only listed values for a field that lists none yet, so nothing from an event is shown', () => {
    const [first] = toRows(policy);
    if (!first) throw new Error('no rows');
    const listed = { key: -4, field: 'room', label: 'Room', show: 'values' as const, values: [] };
    expect(toPolicy([{ ...first, fields: [listed] }])?.actions[0]?.fields[0]?.show).toEqual({});
  });
});
