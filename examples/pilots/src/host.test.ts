import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PilotHost } from './host';
import {
  channelMessageEvent,
  chargeNoShowFee,
  decideApproval,
  moveWebsite,
  postJournal,
  propertyDate,
  refundWithApproval,
  saveWebsite,
  sendCampaign,
} from './rules';

let host: PilotHost;
beforeEach(() => {
  host = new PilotHost();
});
afterEach(() => host.close());
const command = (eventId: string, tenant = 't_a', actor = 'usr_a') => ({ eventId, tenant, actor });
const outcomes = () => host.pending().map((event) => [event.action, event.outcome]);

describe('outbox', () => {
  it('rolls back the change and its event together', () => {
    expect(() =>
      host.transact((tx) => {
        tx.put('website', 't_a', 'site', { name: 'New' });
        tx.record({ id: 'e1', action: 'website.settings.updated', outcome: 'success' });
        throw new Error('disk full');
      }),
    ).toThrow('disk full');
    expect(host.get('website', 't_a', 'site')).toBeUndefined();
    expect(host.pending()).toEqual([]);
  });

  it('keeps the change and the same event id when delivery fails, then delivers once', async () => {
    postJournal(host, command('e1'), 'je_1', '1250.00');
    await expect(host.deliver(() => Promise.reject(new Error('unreachable')))).rejects.toThrow('unreachable');
    expect(host.get('journal', 't_a', 'je_1')).toMatchObject({ status: 'posted', amount: '1250.00' });
    const sent: string[] = [];
    const send = async (events: { id: string }[]) => {
      sent.push(...events.map((event) => event.id));
    };
    expect(await host.deliver(send)).toBe(1);
    expect(await host.deliver(send)).toBe(0);
    expect(sent).toEqual(['e1']);
  });

  it('still holds the event after the process dies between commit and delivery', () => {
    const directory = mkdtempSync(join(tmpdir(), 'logbird-pilot-host-'));
    const path = join(directory, 'host.db');
    try {
      const child = spawnSync(process.execPath, ['--experimental-strip-types', resolve(import.meta.dirname, 'crash-after-commit.ts'), path], {
        encoding: 'utf8',
      });
      expect(child.status, child.stderr).toBe(7);
      const recovered = new PilotHost(path);
      expect(recovered.get('journal', 'books_orchid', 'je_1')).toMatchObject({ status: 'posted' });
      expect(recovered.pending().map((event) => event.id)).toEqual(['crash-1']);
      recovered.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

it('CMS: records a real change once and an unchanged save never', () => {
  const site = { name: 'Harbor', cancellationHours: 24 };
  host.transact((tx) => tx.put('website', 't_a', 'site', site));
  expect(saveWebsite(host, command('e1'), 'site', { ...site })).toBe(false);
  expect(saveWebsite(host, command('e2'), 'site', { ...site, cancellationHours: 48 })).toBe(true);
  expect(host.pending().map((event) => event.changes)).toEqual([[{ field: 'cancellationHours', before: 24, after: 48 }]]);
});

it('CMS: a move writes one event for each tenant', () => {
  host.transact((tx) => tx.put('website', 't_a', 'site', { name: 'Harbor' }));
  moveWebsite(host, command('e1'), 'site', 't_b');
  expect(host.pending().map((event) => [event.tenant?.id, event.action])).toEqual([
    ['t_a', 'website.moved_out'],
    ['t_b', 'website.moved_in'],
  ]);
});

it('Accounting: a repeated posting creates no second journal or event', () => {
  expect(postJournal(host, command('e1'), 'je_1', '1250.00')).toBe('posted');
  expect(postJournal(host, command('e2'), 'je_1', '1250.00')).toBe('already_posted');
  expect(host.pending()).toHaveLength(1);
});

it('CRM: blocks unknown and withdrawn consent, and splits past 64 targets', () => {
  const contacts = Array.from({ length: 130 }, (_, i) => `con_${i}`);
  host.transact((tx) => {
    for (const id of contacts.slice(0, 128)) tx.put('contact', 't_a', id, { marketingConsent: true });
    tx.put('contact', 't_a', 'con_128', { marketingConsent: false });
  });
  const { included, blocked } = sendCampaign(host, command('e1'), 'cmp', contacts);
  expect(included).toHaveLength(128);
  expect(blocked).toEqual(['con_128', 'con_129']);
  const events = host.pending();
  expect(events.map((event) => event.targets?.length)).toEqual([64, 64, 3]);
  expect(new Set(events.map((event) => event.context?.operationId)).size).toBe(1);
  expect(events.flatMap((event) => event.targets ?? []).filter((target) => target.type === 'contact')).toHaveLength(128);
});

it('AI: refuses self-approval, a changed amount, an expired approval and a second refund', () => {
  const now = new Date('2026-11-16T09:00:00Z');
  host.transact((tx) => {
    tx.put('approval', 't_a', 'apr', { status: 'pending', requestedBy: 'usr_kai', amount: '40.00', expiresAt: '2026-11-16T10:00:00Z' });
  });
  expect(refundWithApproval(host, command('e0', 't_a', 'usr_kai'), 'apr', '40.00', now)).toBe('not_approved');
  expect(decideApproval(host, command('e1', 't_a', 'usr_kai'), 'apr')).toBe('self_approval');
  expect(decideApproval(host, command('e2', 't_a', 'usr_mona'), 'apr')).toBe('granted');
  expect(refundWithApproval(host, command('e3', 't_a', 'usr_kai'), 'apr', '400.00', now)).toBe('amount_changed');
  expect(refundWithApproval(host, command('e4', 't_a', 'usr_kai'), 'apr', '40.00', new Date('2026-11-16T10:00:00Z'))).toBe('approval_expired');
  expect(refundWithApproval(host, command('e5', 't_a', 'usr_kai'), 'apr', '40.00', now)).toBe('started');
  expect(refundWithApproval(host, command('e6', 't_a', 'usr_kai'), 'apr', '40.00', now)).toBe('approval_used');
  expect(outcomes().filter(([action, outcome]) => action === 'payment.refund' && outcome === 'success')).toHaveLength(1);
});

describe('Hospitality', () => {
  // 22:30 UTC on 16 November is already the 17th in Dubai and still the 16th in Lisbon.
  const now = new Date('2026-11-16T22:30:00Z');
  beforeEach(() => {
    host.transact((tx) => {
      tx.put('property', 'dune', 'dune', { timeZone: 'Asia/Dubai' });
      tx.put('property', 'reef', 'reef', { timeZone: 'Europe/Lisbon' });
      for (const tenant of ['dune', 'reef']) tx.put('booking', tenant, 'bk', { status: 'confirmed', arrival: '2026-11-16' });
    });
  });

  it("uses each property's own date", () => {
    expect([propertyDate(now, 'Asia/Dubai'), propertyDate(now, 'Europe/Lisbon')]).toEqual(['2026-11-17', '2026-11-16']);
    expect(chargeNoShowFee(host, command('e1', 'dune'), 'bk', now)).toBe('charged');
    expect(chargeNoShowFee(host, command('e2', 'reef'), 'bk', now)).toBe('not_due');
    expect(chargeNoShowFee(host, command('e3', 'dune'), 'bk', now)).toBe('already_charged');
  });

  it('does not charge a cancelled booking or one whose status it cannot read', () => {
    host.transact((tx) => tx.put('booking', 'dune', 'bk', { status: 'cancelled', arrival: '2026-11-16' }));
    expect(chargeNoShowFee(host, command('e1', 'dune'), 'bk', now)).toBe('not_confirmed');
    expect(chargeNoShowFee(host, command('e2', 'dune'), 'missing', now)).toBe('status_unavailable');
    expect(outcomes()).toEqual([['booking.no_show_fee.skipped', 'success']]);
  });

  it('gives a repeated channel message the same event', () => {
    const message = () => channelMessageEvent('dune', 'msg-1', now.toISOString(), 'bk');
    expect(message()).toEqual(message());
  });
});
