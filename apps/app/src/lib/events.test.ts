import type { AuditEvent } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import {
  actorLabel,
  causedCount,
  childPreview,
  distinctParties,
  eventSentence,
  humanizeNoun,
  partyKey,
  sentenceSubject,
  unlinkedPartyLabel,
} from './events';

function event(patch: Partial<AuditEvent>): AuditEvent {
  return {
    id: 'evt_1',
    projectId: 'project_1',
    timestamp: '2026-11-05T10:00:00.000Z',
    receivedAt: '2026-11-05T10:00:00.000Z',
    environment: 'production',
    action: 'thing.done',
    category: 'thing',
    outcome: 'success',
    severity: 'info',
    description: '',
    actor: null,
    impersonator: null,
    executor: null,
    tenant: null,
    source: null,
    targets: [],
    changes: [],
    context: { operationId: '', parentEventId: '', requestId: '', traceId: '', ip: '', userAgent: '' },
    attributes: {},
    conformance: 0,
    schemaVersion: '1',
    sdk: '',
    ...patch,
  } as AuditEvent;
}

const vera = { type: 'user', id: 'usr_vera', name: 'Vera Validator', email: 'vera@logbird.local' };

describe('eventSentence', () => {
  it.each(['a  b', ' a', 'a ', 'a\n b', 'a\t b'])('keeps whitespace in a generated change title for %j', (before) => {
    const e = event({
      action: 'article.updated',
      actor: vera,
      targets: [{ type: 'article', name: 'Spring guide', id: 'art_1' }],
      changes: [{ field: 'subtitle', before, after: 'C', beforeKind: 'string', afterKind: 'string' }],
    });
    expect(eventSentence(e)).toBe(`Vera Validator changed Spring guide’s subtitle from ${JSON.stringify(before)} to "C"`);
  });

  it('does not credit the first target with a change stated for another record', () => {
    const room = (id: string) => ({ type: 'room', id, name: `Room ${id}` });
    const price = (id: string) => ({ field: 'price', before: '10', after: '12', record: { type: 'room', id } });
    const rooms = (changes: AuditEvent['changes']) =>
      eventSentence(event({ action: 'room.updated', actor: vera, targets: [room('1'), room('2')], changes }));
    expect(rooms([price('1')])).toBe('Vera Validator changed Room 1’s price from 10 to 12');
    expect(rooms([price('2')])).toBe('Vera Validator changed price from 10 to 12');
    expect(rooms([price('1'), price('2')])).toBe('Vera Validator changed price');
  });

  it('describes an explicitly empty after value as a change', () => {
    const e = event({
      action: 'article.updated',
      actor: vera,
      targets: [{ type: 'article', name: 'Spring guide', id: 'art_1' }],
      changes: [{ field: 'subtitle', before: 'Planning your trip', after: '', beforeKind: 'string', afterKind: 'string' }],
    });
    expect(eventSentence(e)).toBe('Vera Validator changed Spring guide’s subtitle from "Planning your trip" to ""');
  });

  it('describes a legacy blank without guessing whether it was absent', () => {
    const e = event({
      action: 'article.updated',
      actor: vera,
      targets: [{ type: 'article', name: 'Spring guide', id: 'art_1' }],
      changes: [{ field: 'subtitle', before: 'Draft', after: '' }],
    });
    expect(eventSentence(e)).toBe('Vera Validator changed Spring guide’s subtitle');
  });

  it('keeps quoted text distinct from an equal-looking boolean', () => {
    const e = event({
      action: 'article.updated',
      actor: vera,
      targets: [{ type: 'article', name: 'Spring guide', id: 'art_1' }],
      changes: [{ field: 'featured', before: 'false', after: 'false', beforeKind: 'string', afterKind: 'boolean' }],
    });
    expect(eventSentence(e)).toBe('Vera Validator changed Spring guide’s featured from "false" to false');
  });

  it('preserves customer role values even when a token resembles a workspace role', () => {
    const e = event({
      action: 'member.role.changed',
      actor: vera,
      targets: [{ type: 'user', name: 'Sara', id: 'usr_sara' }],
      changes: [{ field: 'role', before: 'a,b', after: 'member' }],
    });
    expect(eventSentence(e)).toBe('Vera Validator changed Sara’s role from a,b to member');
    expect(eventSentence({ ...e, changes: [{ field: 'role', before: 'admin', after: 'member', beforeKind: 'string', afterKind: 'string' }] })).toBe(
      'Vera Validator changed Sara’s role from "admin" to "member"',
    );
  });

  it('preserves a customer retention change with a non-integer value', () => {
    const e = event({
      action: 'project.retention.changed',
      actor: vera,
      targets: [{ type: 'project', name: 'Spring guide', id: 'project_1' }],
      changes: [{ field: 'retentionDays', before: '90.5', after: '180' }],
    });
    expect(eventSentence(e)).toBe('Vera Validator changed Spring guide’s retention from 90.5 to 180');
  });

  it('keeps a producer description', () => {
    expect(eventSentence(event({ description: 'Lina changed the policy', actor: vera }))).toBe('Lina changed the policy');
  });

  it('humanizes nouns and quotes a named target of the same kind', () => {
    const e = event({
      action: 'api_key.created',
      description: 'api_key.created',
      actor: vera,
      targets: [{ type: 'api_key', id: 'key_1', name: 'Production' }],
    });
    expect(eventSentence(e)).toBe('Vera Validator created API key ‘Production’');
  });

  it('falls back to the humanized noun when the target has no name', () => {
    const e = event({ action: 'invite_link.created', actor: vera, targets: [{ type: 'invite_link', id: 'lnk_1', name: '' }] });
    expect(eventSentence(e)).toBe('Vera Validator created an invite link');
  });

  it('credits a nameless user by email', () => {
    const joiner = { type: 'user', id: 'eDfVurSJNLRLYBx3fzSXdguaj2B79GOg', name: '', email: 'max@logbird.local' };
    const e = event({ action: 'member.joined_via_link', actor: joiner, targets: [{ type: 'user', id: joiner.id, name: '' }] });
    expect(eventSentence(e)).toBe('max@logbird.local joined via link');
    expect(actorLabel(e)).toBe('max@logbird.local');
  });

  it('never drops a target recorded without an id because the actor has none either', () => {
    const e = event({
      action: 'user.updated',
      description: '',
      actor: { type: 'user', id: '', name: 'Lina', email: '' },
      targets: [{ type: 'user', id: '', name: 'Omar' }],
    });
    expect(eventSentence(e)).toContain('Omar');
  });

  it("keeps the object when a worker updates the actor's own record (#333)", () => {
    const lina = { type: 'user', id: 'usr_42', name: 'Lina', email: '' };
    const e = event({
      action: 'user.updated',
      description: '',
      actor: lina,
      executor: { type: 'worker', id: 'wrk_1', name: 'Billing worker', jobId: '', attempt: 0 },
      targets: [{ type: 'user', id: 'usr_42', name: 'Lina' }],
    });
    expect(eventSentence(e)).not.toBe('Billing worker updated');
    expect(eventSentence(e)).toContain('Lina');
    // The actor as the subject still reads without repeating themself.
    expect(eventSentence({ ...e, executor: null, action: 'member.joined_via_link' })).toBe('Lina joined via link');
  });

  it('keeps the object when a worker and the actor share a display name (#333)', () => {
    const e = event({
      action: 'user.updated',
      description: '',
      actor: { type: 'user', id: 'usr_42', name: 'Lina', email: '' },
      executor: { type: 'worker', id: 'wrk_lina', name: 'Lina', jobId: '', attempt: 0 },
      targets: [{ type: 'user', id: 'usr_42', name: 'Lina' }],
    });
    expect(eventSentence(e)).not.toBe('Lina updated');
    expect(sentenceSubject(e).party).toBe('executor');
  });

  it('never says "Something" for an action-only event', () => {
    const sentence = eventSentence(event({ action: 'validator.key.check' }));
    expect(sentence).toBe('validator.key.check');
    expect(sentence).not.toMatch(/something/i);
  });

  it('names the changed part of a target of another kind', () => {
    const e = event({
      action: 'hotel.policy.updated',
      actor: { type: 'user', id: 'usr_42', name: 'Lina', email: '' },
      targets: [{ type: 'hotel', id: 'hotel_123', name: 'Hotel Sunrise' }],
    });
    expect(eventSentence(e)).toBe('Lina updated Hotel Sunrise’s policy');
  });

  it('names a target of another kind by its name for other verbs', () => {
    const e = event({
      action: 'hotel.policy.approved',
      actor: { type: 'user', id: 'usr_42', name: 'Lina', email: '' },
      targets: [{ type: 'hotel', id: 'hotel_123', name: 'Hotel Sunrise' }],
    });
    expect(eventSentence(e)).toBe('Lina approved Hotel Sunrise');
  });

  it('credits machine executors for work they performed', () => {
    const e = event({
      action: 'crm.contact.upserted',
      actor: vera,
      executor: { type: 'worker', id: 'crm-worker', name: 'CRM worker', jobId: '1', attempt: 1 },
    });
    expect(eventSentence(e)).toBe('CRM worker upserted a crm contact');
  });
});

describe('eventSentence for Logbird management actions', () => {
  const ada = { type: 'user', id: 'usr_ada', name: 'Ada Admin', email: 'ada@logbird.local' };
  const audit = (patch: Partial<AuditEvent>) =>
    event({ projectId: 'ws:org_1', actor: ada, executor: { type: 'api', id: 'api-server', name: '', jobId: '', attempt: 0 }, ...patch });

  it('reads a role change from its recorded change', () => {
    const e = audit({
      action: 'member.role.changed',
      description: 'member.role.changed',
      targets: [{ type: 'user', id: 'usr_2', name: 'member2@logbird.local' }],
      changes: [{ field: 'role', before: 'admin', after: 'member', beforeKind: 'string', afterKind: 'string' }],
    });
    expect(eventSentence(e)).toBe('Ada Admin changed member2@logbird.local’s role from Admin to Member');
    expect(eventSentence(audit({ ...e, changes: [{ field: 'role', before: 'owner,admin', after: 'member' }] }))).toBe(
      'Ada Admin changed member2@logbird.local’s role from Owner, Admin to Member',
    );
    expect(eventSentence(audit({ ...e, changes: [{ field: 'role', before: 'admin,a', after: 'member' }] }))).toBe(
      'Ada Admin changed member2@logbird.local’s role from admin,a to Member',
    );
  });

  it('reads whole-day workspace retention changes', () => {
    const e = audit({
      action: 'project.retention.changed',
      targets: [{ type: 'project', id: 'prj_1', name: 'Validator2 Empty' }],
      changes: [{ field: 'retentionDays', before: '90', after: '180', beforeKind: 'number', afterKind: 'number' }],
    });
    expect(eventSentence(e)).toBe('Ada Admin changed Validator2 Empty’s retention from 90 to 180 days');
    const years = audit({ ...e, changes: [{ field: 'retentionDays', before: '90', after: '365' }] });
    expect(eventSentence(years)).toBe('Ada Admin changed Validator2 Empty’s retention from 90 days to 1 year');
    expect(eventSentence(audit({ ...e, changes: [{ field: 'retentionDays', before: '90', after: '180.5' }] }))).toBe(
      'Ada Admin changed Validator2 Empty’s retention from 90 to 180.5',
    );
    expect(
      eventSentence(audit({ ...e, changes: [{ field: 'retentionDays', before: '90', after: '180', beforeKind: 'string', afterKind: 'number' }] })),
    ).toBe('Ada Admin changed Validator2 Empty’s retention from "90" to 180');
  });

  it('names what changed when the change list is absent', () => {
    const e = audit({ action: 'member.role.changed', targets: [{ type: 'user', id: 'usr_2', name: 'Omar Nasser' }] });
    expect(eventSentence(e)).toBe('Ada Admin changed Omar Nasser’s role');
    const s = audit({ action: 'project.retention.changed', targets: [{ type: 'project', id: 'prj_1', name: 'Cedar Courtyard Bookings' }] });
    expect(eventSentence(s)).toBe('Ada Admin changed Cedar Courtyard Bookings’ retention');
  });

  it('summarizes several changes on a project update', () => {
    const e = audit({
      action: 'project.updated',
      targets: [{ type: 'project', id: 'prj_1', name: 'Front desk' }],
      changes: [
        { field: 'name', before: 'Front office', after: 'Front desk' },
        { field: 'description', before: '', after: 'Check-ins' },
      ],
    });
    expect(eventSentence(e)).toBe('Ada Admin changed Front desk’s name and description');
    const one = audit({ ...e, changes: [{ field: 'name', before: 'Front office', after: 'Front desk' }] });
    expect(eventSentence(one)).toBe('Ada Admin changed Front desk’s name from Front office to Front desk');
    expect(eventSentence(audit({ ...e, changes: [] }))).toBe('Ada Admin updated project ‘Front desk’');
  });

  it('never prints a redacted or very long value inline', () => {
    const e = audit({
      action: 'project.updated',
      targets: [{ type: 'project', id: 'prj_1', name: 'Front desk' }],
      changes: [{ field: 'webhookSecret', before: '[redacted]', after: '[redacted]' }],
    });
    expect(eventSentence(e)).toBe('Ada Admin changed Front desk’s webhook secret');
  });

  it('quotes a saved view by name, and reads naturally without one', () => {
    const named = audit({ action: 'saved_view.deleted', targets: [{ type: 'saved_view', id: 'v1', name: 'T10 ok' }] });
    expect(eventSentence(named)).toBe('Ada Admin deleted saved view ‘T10 ok’');
    const nameless = audit({ action: 'saved_view.deleted', targets: [{ type: 'saved_view', id: 'v1', name: '' }] });
    expect(eventSentence(nameless)).toBe('Ada Admin deleted a saved view');
  });

  it('describes sample data, retention reviews, setup and invite links', () => {
    const project = [{ type: 'project', id: 'prj_1', name: 'Validator2 Sandbox' }];
    expect(eventSentence(audit({ action: 'project.sample_data.loaded', targets: project }))).toBe(
      'Ada Admin loaded sample data into Validator2 Sandbox',
    );
    expect(eventSentence(audit({ action: 'project.sample_data.removed', targets: project }))).toBe(
      'Ada Admin removed sample data from Validator2 Sandbox',
    );
    expect(eventSentence(audit({ action: 'project.retention.reviewed', targets: project }))).toBe(
      'Ada Admin reviewed retention for Validator2 Sandbox',
    );
    expect(
      eventSentence(
        audit({ action: 'project.setup.dismissed', targets: project, changes: [{ field: 'setupDismissed', before: '', after: 'true' }] }),
      ),
    ).toBe('Ada Admin dismissed the setup checklist for Validator2 Sandbox');
    expect(
      eventSentence(
        audit({ action: 'project.setup.dismissed', targets: project, changes: [{ field: 'setupDismissed', before: '', after: 'false' }] }),
      ),
    ).toBe('Ada Admin restored the setup checklist for Validator2 Sandbox');
    const link = [{ type: 'invite_link', id: 'lnk_1', name: 'member' }];
    expect(eventSentence(audit({ action: 'invite_link.created', targets: link }))).toBe('Ada Admin created a member invite link');
    expect(eventSentence(audit({ action: 'invite_link.revoked', targets: [{ ...link[0], name: 'admin' }] as never }))).toBe(
      'Ada Admin revoked an admin invite link',
    );
  });
});

describe('humanizeNoun', () => {
  it('splits separators and upper-cases acronyms', () => {
    expect(humanizeNoun('api_key')).toBe('API key');
    expect(humanizeNoun('project.sample_data')).toBe('project sample data');
    expect(humanizeNoun('retentionDays')).toBe('retention days');
  });
});

it.each([
  ['export.requested', 'Started a CSV export of QA Store (export 12345678)'],
  ['export.completed', 'Exported 205 events from QA Store as CSV (export 12345678)'],
  ['export.failed', 'CSV export of QA Store stopped after 20 events (download canceled) (export 12345678)'],
])('renders the explicit %s export sentence', (action, description) => {
  expect(eventSentence(event({ action, description, actor: vera, targets: [{ type: 'project', id: 'p', name: 'QA Store' }] }))).toBe(description);
});

describe('childPreview', () => {
  const first = '2026-11-05T10:00:00.000Z';
  const last = '2026-11-05T10:00:01.999Z';
  const child = (id: string, description = '') => ({ id, timestamp: first, description, outcome: 'success' as const, action: 'invoice.sent' });
  const detail = {
    event: event({ id: 'root' }),
    parents: [],
    payload: null,
    operationSize: 0,
    childCount: 2,
    childFirstAt: first,
    childLastAt: last,
  };

  it('shows projected rows without an operation, preserving order and falling back to the action for blank descriptions', () => {
    const preview = childPreview({ ...detail, childPreview: [child('a', '  Sent an invoice  '), child('b', '  ')] });
    expect(preview.shown).toEqual([
      { id: 'a', timestamp: first, label: 'Sent an invoice', outcome: 'success' },
      { id: 'b', timestamp: first, label: 'invoice.sent', outcome: 'success' },
    ]);
    expect(preview.total).toBe(2);
    expect(preview.search).toBeUndefined();
  });

  it('links to all children over the full span, including rows beyond the five shown', () => {
    const preview = childPreview({ ...detail, childCount: 9, childPreview: ['a', 'b', 'c', 'd', 'e'].map((id) => child(id)) });
    expect(preview.shown).toHaveLength(5);
    expect(preview.total).toBe(9);
    expect(preview.search).toEqual({ q: 'parent:root', range: '2026-11-05T10:00:00.000Z..2026-11-05T10:00:02.000Z' });
  });

  it('still offers the explorer on older servers without a preview or bounds', () => {
    expect(childPreview(detail).search).toEqual({ q: 'parent:root', range: '2026-11-05T10:00:00.000Z..2026-11-05T10:00:02.000Z' });
    expect(childPreview({ ...detail, childCount: 1, childFirstAt: null, childLastAt: null })).toEqual({
      total: 1,
      shown: [],
      search: { q: 'parent:root', range: 'all' },
    });
  });

  it('keeps the count authoritative and does not narrow a search to bounds that miss a visible row', () => {
    const preview = childPreview({ ...detail, childCount: 1, childPreview: [child('first'), child('extra')] });
    expect(preview.shown.map((row) => row.id)).toEqual(['first']);
    expect(preview.total).toBe(1);
    expect(preview.search?.q).toBe('parent:root');
    const outside = { ...child('other'), timestamp: '2026-11-05T10:00:02.000Z' };
    expect(childPreview({ ...detail, childCount: 1, childPreview: [child('first'), outside] }).search?.range).toBe('all');
    expect(childPreview({ ...detail, childPreview: [outside] }).search).toEqual({ q: 'parent:root', range: 'all' });
  });

  it('excludes a self-link from the rows, count, and explorer filter', () => {
    const self = event({ id: 'root', context: { ...detail.event.context, parentEventId: 'root' } });
    const preview = childPreview({ ...detail, event: self, childCount: 3, childPreview: [child('root'), child('other')] });
    expect(preview.total).toBe(2);
    expect(preview.shown.map((row) => row.id)).toEqual(['other']);
    expect(preview.search?.q).toBe('parent:root -id:root');
    expect(childPreview({ ...detail, event: self, childCount: 1 })).toEqual({ total: 0, shown: [], search: undefined });
  });
});

describe('causedCount', () => {
  const ctx = (parentEventId: string) => ({ operationId: '', parentEventId, requestId: '', traceId: '', ip: '', userAgent: '' });

  it('is the stored child count for a normal event', () => {
    expect(causedCount({ childCount: 3 }, { id: 'root', context: ctx('') })).toBe(3);
  });

  it('does not count an event that names itself as its parent', () => {
    expect(causedCount({ childCount: 1 }, { id: 'self', context: ctx('self') })).toBe(0);
    expect(causedCount({ childCount: 4 }, { id: 'self', context: ctx('self') })).toBe(3);
  });
});

describe('distinctParties', () => {
  const p = (id: string, type = 'user', name = '') => ({ id, type, name });
  it('keeps each id once, in first-seen order, and skips events that recorded no party', () => {
    expect(distinctParties([p('u1'), null, p('u2'), p('u1'), undefined, p('', '', '')])).toEqual([p('u1'), p('u2')]);
  });
  it('never collapses two different parties recorded without an id', () => {
    const parties = distinctParties([p('', 'worker', 'Billing worker'), p('', 'worker', 'Mailer'), p('', 'user'), p('', 'worker', 'Mailer')]);
    expect(parties).toEqual([p('', 'worker', 'Billing worker'), p('', 'worker', 'Mailer'), p('', 'user')]);
  });
  it('counts five distinct actors as five, so "and 1 more" follows the first four', () => {
    const five = distinctParties([p('a'), p('b'), p('', 'user', 'Lina'), p('c'), p('', 'user', 'Omar'), p('a')]);
    expect(five).toHaveLength(5);
    expect(distinctParties([p('a'), p('b'), p('c'), p('d'), p('d')])).toHaveLength(4);
  });
  it('is empty while there are no events yet', () => {
    expect(distinctParties([])).toEqual([]);
  });
});

describe('unlinkedPartyLabel', () => {
  it('reads the name, else the email, else nothing', () => {
    expect(unlinkedPartyLabel({ name: ' Billing worker ' })).toBe('Billing worker');
    expect(unlinkedPartyLabel({ name: '', email: 'lina@example.test' })).toBe('lina@example.test');
    expect(unlinkedPartyLabel({ name: '' })).toBe('');
  });
});

describe('distinctParties, round 2', () => {
  const p = (id: string, type = 'user', name = '', email = '') => ({ id, type, name, email });
  it('tells ID-less actors apart by email', () => {
    expect(distinctParties([p('', 'user', '', 'a@example.test'), p('', 'user', '', 'b@example.test')])).toHaveLength(2);
  });
  it('reads a repeated id by its latest record, in its first place', () => {
    expect(distinctParties([p('u1'), p('u2', 'user', 'Omar'), p('u1', 'user', 'Lina')])).toEqual([p('u1', 'user', 'Lina'), p('u2', 'user', 'Omar')]);
  });
  it('gives no two different parties the same key, whatever their type and name contain', () => {
    expect(partyKey(p('', 'service:billing', 'west'))).not.toBe(partyKey(p('', 'service', 'billing:west')));
    expect(distinctParties([p('', 'service:billing', 'west'), p('', 'service', 'billing:west')])).toHaveLength(2);
  });
});
