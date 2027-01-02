import { randomUUID } from 'node:crypto';
import type { CaseDetail, CaseSearchResponse, CustomerSummary, InternalSummary, RelatedEvidenceResponse, SupportQuestion } from '@logbird/contracts';
import { prisma } from '@logbird/database';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { answered, events, lodge, nour, openScenario, palm, type Person, site } from './support-scenario';

vi.hoisted(() => {
  process.env.AUTH_RATE_LIMIT_PER_MINUTE = '10000';
  process.env.PUBLIC_RATE_LIMIT_PER_MINUTE = '10000';
});

let f: Awaited<ReturnType<typeof openScenario>>;
let owner: Person;
let agent: Person;
let colleague: Person;
let outsider: Person;

const call = (who: Person, path: string, method?: string, body?: unknown) => f.call(who, path, method, body);
const ok = answered;
async function refused(response: Response | Promise<Response>, status: number, code: string) {
  const { error } = await ok<{ error: { code: string } }>(response, status);
  expect(error.code).toBe(code);
}
const openCase = (who: Person, extra: object = {}) =>
  ok<CaseDetail>(call(who, '/cases', 'POST', { title: 'Rooms disappeared', tenantId: palm.id, environment: 'production', ...extra }), 201);

beforeAll(async () => {
  f = await openScenario('support-cases');
  // All are stored, the old one too, so a case that does not show one is leaving it out.
  expect(await f.count()).toBe(events.length);
  owner = await f.join('owner');
  agent = await f.join('member');
  colleague = await f.join('member');
  outsider = await f.join('member');
}, 60_000);
afterAll(() => f?.close(), 60_000);

describe('finding the customer and the answer', () => {
  it('turns a reference into the customers it belongs to, without putting it in a URL', async () => {
    const found = await ok<{ data: { tenant: { id: string }; environment: string; matched: string[] }[] }>(
      call(agent, '/support/lookup', 'POST', { reference: nour.email }),
    );
    expect(found.data).toMatchObject([{ tenant: { id: palm.id }, environment: 'production', matched: ['actor'] }]);
    const record = await ok<{ data: { tenant: { id: string }; environment: string }[] }>(
      call(agent, '/support/lookup', 'POST', { reference: site.id }),
    );
    expect(record.data.map((entry) => `${entry.tenant.id}/${entry.environment}`).sort()).toEqual([
      'hotel_oak/production',
      'hotel_palm/production',
      'hotel_palm/staging',
    ]);
  });

  it('answers questions inside the case only, and shows the query it ran', async () => {
    const { id } = await openCase(agent);
    const ask = (question: SupportQuestion) => ok<CaseSearchResponse>(call(agent, `/cases/${id}/search`, 'POST', { question }));

    const history = await ask({ id: 'record_history', record: site });
    expect(history.data.map((event) => event.id)).toEqual(['evt_rooms', 'evt_sync_1', 'evt_mapping']);
    expect(history.q).toBe('record:"site:site_1"');

    const raised = await ask({ id: 'number_changed', field: 'price', direction: 'increased' });
    expect(raised.data.map((event) => event.id)).toEqual(['evt_price_down', 'evt_price']);
    expect(raised.matches).toEqual({ yes: ['evt_price'], undecided: [] });

    const after = await ask({ id: 'failed_after', action: 'payment.captured' });
    expect(after.firstStep).toMatchObject({ operations: 1, complete: true });
    expect(after.matches?.yes).toEqual(['evt_late_fail']);
    expect(after.data.map((event) => event.id)).toContain('evt_early_fail');
    expect((await ask({ id: 'failed_after', action: 'payment.refunded' })).data).toEqual([]);

    expect((await ask({ id: 'on_behalf', person: 'staff_lee' })).data.map((event) => event.id)).toEqual(['evt_mapping']);
    expect((await ask({ id: 'automated' })).data.map((event) => event.id)).toEqual(['evt_rooms']);

    // An edited query cannot leave the case.
    const edited = await ok<CaseSearchResponse>(call(agent, `/cases/${id}/search`, 'POST', { q: 'action:* OR tenant:hotel_oak OR env:staging' }));
    expect(edited.data.map((event) => event.id)).not.toEqual(expect.arrayContaining(['evt_oak']));
    expect(edited).toMatchObject({ matches: null, limits: [expect.stringContaining('not proof')] });
    expect(edited.data.every((event) => event.tenant?.id === palm.id && event.environment === 'production')).toBe(true);
    await refused(call(agent, `/cases/${id}/search`, 'POST', { q: 'action:x) OR (env:staging' }), 422, 'invalid_query');
  });

  it('matches a field, its values and the record on one change', async () => {
    const { id } = await openCase(agent);
    const ask = async (question: SupportQuestion) => {
      const found = await ok<CaseSearchResponse>(call(agent, `/cases/${id}/search`, 'POST', { question }));
      return { found: found.data.map((event) => event.id), ...found.matches };
    };
    const annex = { type: 'site', id: 'site_annex' };
    const value = (field: string, before?: string, after?: string) => ({ id: 'value_changed', field, before, after }) as const;
    expect(await ask(value('review', 'approved', 'rejected'))).toEqual({
      found: ['evt_rejected', 'evt_split'],
      yes: ['evt_rejected'],
      undecided: [],
    });
    expect(await ask({ ...value('rooms', '777', '888'), record: lodge })).toEqual({ found: ['evt_two_sites'], yes: [], undecided: [] });
    expect(await ask({ ...value('rooms', '4', '2'), record: lodge })).toMatchObject({ yes: ['evt_two_sites'] });
    expect(await ask({ ...value('rooms', '555'), record: lodge })).toEqual({ found: ['evt_unclear'], yes: [], undecided: ['evt_unclear'] });
    expect(await ask({ ...value('plan:tier', 'A:1', 'B*2'), record: annex })).toMatchObject({ yes: ['evt_two_sites'] });
    expect((await ask(value('plan', 'tier:A:1'))).found).toEqual([]);
    expect(await ask(value('card', undefined, '****1111'))).toEqual({ found: ['evt_mixed'], yes: [], undecided: ['evt_mixed'] });
    expect(await ask({ id: 'number_changed', field: 'rooms', direction: 'increased', record: lodge })).toEqual({
      found: ['evt_unclear', 'evt_mixed', 'evt_two_sites'],
      yes: ['evt_mixed'],
      undecided: ['evt_unclear'],
    });
  });

  it('saves a question as a view whose query is exactly what the question asks', async () => {
    const question = { id: 'value_changed', field: 'status', before: 'approved', after: 'rejected' };
    const q = 'change.before:"status:approved" AND change.after:"status:rejected"';
    const saved = await ok<{ id: string; state: object }>(
      call(agent, '/views', 'POST', { name: 'Rejections', description: null, state: { q, question } }),
      201,
    );
    expect(saved.state).toMatchObject({ q, question });
    // A view saved before questions paired a field with its value keeps its query and stops claiming to be the question.
    const loose = 'changes.field:"status" AND changes.before:"approved" AND changes.after:"rejected"';
    const old = await prisma.savedView.create({
      data: { projectId: f.project, createdById: agent.userId, name: 'Old rejections', state: { q: loose, question } },
    });
    const views = await ok<{ data: { id: string; state: { q: string; question?: object } }[] }>(call(agent, '/views'));
    expect(views.data.find((view) => view.id === saved.id)?.state).toMatchObject({ q, question });
    expect(views.data.find((view) => view.id === old.id)?.state).toMatchObject({ q: loose });
    expect(views.data.find((view) => view.id === old.id)?.state).not.toHaveProperty('question');
    await refused(call(agent, '/views', 'POST', { name: 'Edited', description: null, state: { q: 'action:x', question } }), 422, 'validation_error');
    await refused(
      call(agent, '/views', 'POST', {
        name: 'Two steps',
        description: null,
        state: { q: 'outcome:(failure OR denied OR partial)', question: { id: 'failed_after', action: 'payment.captured' } },
      }),
      422,
      'question_not_saveable',
    );
  });

  it('follows stated causes, the operation and the attempts of the job', async () => {
    const { id } = await openCase(agent);
    const related = await ok<RelatedEvidenceResponse>(call(agent, `/cases/${id}/related`, 'POST', { eventId: 'evt_rooms' }));
    expect(related).toMatchObject({ causes: ['evt_mapping'], causesEnd: 'no_parent_stated', complete: true, reasons: [] });
    expect(related.retry).toMatchObject({ jobId: 'job_77', attempts: [{ attempt: 1, outcome: 'failure' }, { attempt: 3 }], missing: [2] });
    expect(related.records[0]?.links.find((link) => link.eventId === 'evt_rooms')).toMatchObject({ relation: 'itself', effect: 'committed' });
    expect(related.gaps.map((gap) => gap.code)).toContain('value_hidden');
    const several = await ok<RelatedEvidenceResponse>(call(agent, `/cases/${id}/related`, 'POST', { eventId: 'evt_unclear' }));
    expect(several.records.map((entry) => entry.links.map((link) => link.effect))).toEqual([['unknown'], ['unknown']]);
    expect(several.gaps).toMatchObject([
      { code: 'record_not_stated', eventIds: ['evt_unclear'] },
      { code: 'commit_not_stated', eventIds: ['evt_unclear'] },
    ]);
    const cause = await ok<RelatedEvidenceResponse>(call(agent, `/cases/${id}/related`, 'POST', { eventId: 'evt_mapping' }));
    expect(cause.effects.map((effect) => effect.eventId).sort()).toEqual(['evt_rooms', 'evt_sync_1']);
    for (const eventId of ['evt_oak', 'evt_staging', 'evt_old', 'evt_never'])
      await refused(call(agent, `/cases/${id}/related`, 'POST', { eventId }), 404, 'not_found');
  });
});

describe('who may open and change a case', () => {
  it('keeps a restricted case from other members, and lets admins in', async () => {
    const { id, url, permissions } = await openCase(agent, { ticketRef: 'SUP-1042' });
    expect(permissions).toEqual({ edit: true, manage: true });
    expect(url).not.toMatch(/SUP|palm|Rooms/);
    const paths: [string, string, unknown?][] = [
      ['', 'GET'],
      ['', 'PATCH', { revision: 1, title: 'x' }],
      ['/grants', 'PUT', { revision: 1, grants: [] }],
      ['/evidence', 'POST', { revision: 1, remove: ['evt_rooms'] }],
      ['/search', 'POST', { q: 'action:*' }],
      ['/related', 'POST', { eventId: 'evt_rooms' }],
      ['/summaries/internal', 'GET'],
      ['/summaries/customer', 'GET'],
      ['/resolve', 'POST', { revision: 1, outcome: 'not_reproduced' }],
      ['/reopen', 'POST', { revision: 1, note: 'x' }],
    ];
    for (const [path, method, body] of paths) await refused(call(outsider, `/cases/${id}${path}`, method, body), 404, 'not_found');
    const listed = (who: Person) => ok<{ data: { id: string }[] }>(call(who, '/cases/list', 'POST', { ticketRef: 'SUP-1042' }));
    expect((await listed(outsider)).data).toEqual([]);
    expect((await listed(agent)).data.map((entry) => entry.id)).toEqual([id]);
    expect((await listed(owner)).data.map((entry) => entry.id)).toEqual([id]);
  });

  it('separates view, edit and manage, and ends access with the grant, the role or the membership', async () => {
    const opened = await openCase(agent);
    const path = `/cases/${opened.id}`;
    const share = (revision: number, access?: string) =>
      call(agent, `${path}/grants`, 'PUT', { revision, grants: access ? [{ memberId: colleague.memberId, access }] : [] });

    await ok(share(1, 'view'));
    expect((await ok<CaseDetail>(call(colleague, path))).permissions).toEqual({ edit: false, manage: false });
    await refused(call(colleague, path, 'PATCH', { revision: 2, title: 'x' }), 403, 'forbidden');

    await ok(share(2, 'edit'));
    await ok(call(colleague, path, 'PATCH', { revision: 3, title: 'Rooms at zero' }));
    // An editor cannot decide who else gets in.
    await refused(call(colleague, path, 'PATCH', { revision: 4, visibility: 'project' }), 403, 'forbidden');
    await refused(call(colleague, `${path}/grants`, 'PUT', { revision: 4, grants: [] }), 403, 'forbidden');
    // A change made from an old copy is refused.
    await refused(share(1), 409, 'case_changed');

    await ok(share(4));
    await refused(call(colleague, path), 404, 'not_found');

    await ok(call(agent, path, 'PATCH', { revision: 5, assigneeMemberId: colleague.memberId }));
    expect((await ok<CaseDetail>(call(colleague, path))).permissions.manage).toBe(true);
    // Handing the case back answers with the saved change, and then it is closed to them.
    const handedBack = await ok<CaseDetail>(call(colleague, path, 'PATCH', { revision: 6, assigneeMemberId: null }));
    expect(handedBack).toMatchObject({ revision: 7, assignee: null, permissions: { edit: false, manage: false } });
    await refused(call(colleague, path), 404, 'not_found');

    await ok(share(7, 'edit'));
    await prisma.member.delete({ where: { id: colleague.memberId } });
    await refused(call(colleague, path), 404, 'not_found');
    // Joining again starts from nothing.
    colleague.memberId = await f.enrol(colleague.userId, 'admin');
    await ok(call(colleague, path));
    await prisma.member.update({ where: { id: colleague.memberId }, data: { role: 'member' } });
    await refused(call(colleague, path), 404, 'not_found');
    await refused(call(colleague, path, 'PATCH', { revision: 8, title: 'x' }), 404, 'not_found');

    await refused(
      call(agent, `${path}/grants`, 'PUT', { revision: 8, grants: [{ memberId: randomUUID(), access: 'view' }] }),
      422,
      'validation_error',
    );
    await ok(call(agent, path, 'PATCH', { revision: 8, visibility: 'project' }));
    expect((await ok<CaseDetail>(call(outsider, path))).permissions).toEqual({ edit: false, manage: false });
  });

  it('applies one of two simultaneous changes', async () => {
    const { id } = await openCase(agent);
    const answers = await Promise.all(['a', 'b', 'c'].map((title) => call(agent, `/cases/${id}`, 'PATCH', { revision: 1, title })));
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409, 409]);
  });

  it('lets only admins write the customer policy and the ticket link', async () => {
    const settings = { ticketUrlTemplate: 'https://support.example.test/tickets/{ticket}' };
    await refused(call(agent, '/support/settings', 'PATCH', settings), 403, 'forbidden');
    await ok(call(owner, '/support/settings', 'PATCH', settings));
    const opened = await openCase(agent, { ticketRef: 'SUP-7' });
    expect(opened.ticketUrl).toBe('https://support.example.test/tickets/SUP-7');
  });
});

describe('evidence, summaries and resolution', () => {
  it('works a case from evidence to a customer reply, a resolution and a reopening', async () => {
    await ok(
      call(owner, '/support/settings', 'PATCH', {
        customerPolicy: {
          actions: [
            {
              action: 'availability.changed',
              label: 'Room availability changed',
              fields: [{ field: 'rooms', label: 'Rooms available', show: 'number' }],
            },
          ],
        },
      }),
    );
    const opened = await openCase(agent, { record: site, ticketRef: 'SUP-1043', evidenceIds: ['evt_rooms', 'evt_mapping'] });
    const path = `/cases/${opened.id}`;
    // Another customer's event, another environment, one past retention and one that never existed all answer the same.
    for (const eventId of ['evt_oak', 'evt_staging', 'evt_old', 'evt_never'])
      await refused(call(agent, `${path}/evidence`, 'POST', { revision: 1, set: [{ eventId }] }), 422, 'evidence_unavailable');
    await ok(
      call(agent, `${path}/evidence`, 'POST', { revision: 1, set: ['evt_rooms', 'evt_mapping'].map((eventId) => ({ eventId, forCustomer: true })) }),
    );

    const internal = await ok<InternalSummary>(call(agent, `${path}/summaries/internal`));
    expect(internal.facts).toMatchObject([
      { eventId: 'evt_mapping', settlement: 'unknown', onBehalfBy: { id: 'staff_lee' } },
      { eventId: 'evt_rooms', settlement: 'committed', causedBy: 'evt_mapping', executor: { jobId: 'job_77', attempt: 3 } },
    ]);
    expect(internal.gaps.map((gap) => gap.code)).toEqual(expect.arrayContaining(['commit_not_stated', 'value_hidden', 'cause_not_stated']));

    const customer = await ok<CustomerSummary>(call(agent, `${path}/summaries/customer`));
    expect(customer.customer.facts).toMatchObject([
      { label: 'Room availability changed', status: 'confirmed', changes: [{ label: 'Rooms available', before: '5', after: '0' }] },
    ]);
    expect(customer.review.withheld).toEqual([{ eventId: 'evt_mapping', reason: 'action_not_allowed' }]);
    expect(JSON.stringify(customer.customer)).not.toMatch(/evt_|usr_|staff_|site_1|UNTRUSTED|fictional|SUP-|redacted|job_/);

    await refused(call(agent, `${path}/resolve`, 'POST', { revision: 2, outcome: 'fixed' }), 422, 'validation_error');
    await refused(call(agent, `${path}/resolve`, 'POST', { revision: 2, outcome: 'fixed', evidenceIds: ['evt_price'] }), 422, 'validation_error');
    const resolved = await ok<CaseDetail>(
      call(agent, `${path}/resolve`, 'POST', { revision: 2, outcome: 'cause_confirmed', evidenceIds: ['evt_rooms'], note: 'Mapping put back.' }),
    );
    expect(resolved.status).toBe('resolved');
    await refused(call(agent, `${path}/evidence`, 'POST', { revision: 3, remove: ['evt_rooms'] }), 409, 'case_resolved');
    const reopened = await ok<CaseDetail>(
      call(agent, `${path}/reopen`, 'POST', { revision: 3, note: 'It happened again.', evidenceIds: ['evt_price'] }),
    );
    expect(reopened.status).toBe('open');
    expect(reopened.evidence.map((entry) => entry.eventId)).toContain('evt_price');
    expect(reopened.history.map((entry) => entry.type)).toEqual(['opened', 'evidence_changed', 'resolved', 'reopened']);
    expect(reopened.history[2]).toMatchObject({ outcome: 'cause_confirmed', evidenceIds: ['evt_rooms'], note: 'Mapping put back.' });
  });

  it('keeps another record’s values out of both summaries', async () => {
    const ids = ['evt_two_sites', 'evt_mixed', 'evt_unclear'];
    const opened = await openCase(agent, { record: lodge, evidenceIds: ids });
    const path = `/cases/${opened.id}`;
    await ok(call(agent, `${path}/evidence`, 'POST', { revision: 1, set: ids.map((eventId) => ({ eventId, forCustomer: true })) }));
    const internal = await ok<InternalSummary>(call(agent, `${path}/summaries/internal`));
    expect(internal.facts.map((fact) => [fact.eventId, fact.settlement])).toEqual([
      ['evt_two_sites', 'committed'],
      ['evt_mixed', 'mixed'],
      ['evt_unclear', 'unknown'],
    ]);
    expect(Object.fromEntries(internal.gaps.map((gap) => [gap.code, gap.eventIds]))).toMatchObject({
      other_record: ['evt_two_sites'],
      record_not_stated: ['evt_unclear'],
      value_hidden: ['evt_mixed'],
    });
    const { customer, review } = await ok<CustomerSummary>(call(agent, `${path}/summaries/customer`));
    expect(customer.facts).toMatchObject([
      { status: 'confirmed', changes: [{ before: '4', after: '2' }] },
      { status: 'partly_confirmed', changes: [{ before: '2', after: '6' }] },
    ]);
    expect(review.withheld).toEqual([{ eventId: 'evt_unclear', reason: 'record_not_stated' }]);
    expect(review.valuesWithheld).toEqual([{ eventId: 'evt_two_sites', field: 'rooms', reason: 'other_record' }]);
    // Timestamp milliseconds can match the private room values, for example .888Z.
    const content = JSON.stringify([internal, customer, review], (key, value) =>
      ['generatedAt', 'at', 'receivedAt'].includes(key) ? undefined : value,
    );
    expect(content).not.toMatch(/777|888|555|666|1111|B\*2/);
  });

  it('gives a customer no values from different records when the case names none', async () => {
    const opened = await openCase(agent, { evidenceIds: ['evt_rooms', 'evt_mixed'] });
    const path = `/cases/${opened.id}`;
    const mark = (revision: number, ...ids: string[]) =>
      ok(call(agent, `${path}/evidence`, 'POST', { revision, set: ids.map((eventId) => ({ eventId, forCustomer: true })) }));
    await mark(1, 'evt_rooms');
    const one = await ok<CustomerSummary>(call(agent, `${path}/summaries/customer`));
    expect(one.customer.facts).toMatchObject([{ changes: [{ before: '5', after: '0' }] }]);
    await mark(2, 'evt_mixed');
    const both = await ok<CustomerSummary>(call(agent, `${path}/summaries/customer`));
    expect(both.customer.facts.map((fact) => fact.changes)).toEqual([[], []]);
    expect(both.review.valuesWithheld).toEqual([
      { eventId: 'evt_rooms', field: 'rooms', reason: 'several_records' },
      { eventId: 'evt_mixed', field: 'rooms', reason: 'several_records' },
    ]);
    expect(JSON.stringify(both.customer)).not.toMatch(/site_|evt_/);
  });

  it('drops evidence from both summaries as soon as it is past retention', async () => {
    const opened = await openCase(agent, { record: site, evidenceIds: ['evt_rooms'] });
    const path = `/cases/${opened.id}`;
    await ok(call(agent, `${path}/evidence`, 'POST', { revision: 1, set: [{ eventId: 'evt_rooms', forCustomer: true }] }));
    // The event is still stored: the case follows the policy, not the next cleanup run.
    await prisma.caseEvidence.create({ data: { caseId: opened.id, eventId: 'evt_old', forCustomer: true } });
    const customer = await ok<CustomerSummary>(call(agent, `${path}/summaries/customer`));
    expect(customer.review.withheld).toEqual([{ eventId: 'evt_old', reason: 'unavailable' }]);
    expect(customer.customer.gaps.map((gap) => gap.code)).toContain('unavailable');
    const internal = await ok<InternalSummary>(call(agent, `${path}/summaries/internal`));
    expect(internal.gaps.find((gap) => gap.code === 'evidence_unavailable')?.eventIds).toEqual(['evt_old']);
    await refused(call(agent, `${path}/resolve`, 'POST', { revision: 2, outcome: 'fixed', evidenceIds: ['evt_old'] }), 422, 'evidence_unavailable');
  });

  it('writes ids, never case content, to the activity every member can read', async () => {
    const opened = await openCase(agent, { title: 'PRIVATE-TITLE', ticketRef: 'PRIVATE-1' });
    await ok(call(agent, `/cases/${opened.id}/resolve`, 'POST', { revision: 1, outcome: 'not_reproduced', note: 'PRIVATE-NOTE' }));
    const written = await prisma.auditOutbox.findMany({ where: { stream: `ws:${f.org}` } });
    const about = written.map((row) => JSON.stringify(row.payload)).filter((payload) => payload.includes(opened.id));
    expect(about.length).toBe(2);
    expect(about.join()).not.toMatch(/PRIVATE|hotel_palm/);
  });
});
