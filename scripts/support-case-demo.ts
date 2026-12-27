import type {
  CaseDetail,
  CaseSearchResponse,
  CustomerSummary,
  InternalSummary,
  RelatedEvidenceResponse,
  SupportLookupResponse,
} from '@logbird/contracts';

/**
 * Works one fictional support case from a reference to a customer reply, against the services in `.env` and inside this
 * process. It creates its own workspace and project, and removes both when it ends.
 */
if (process.env.NODE_ENV === 'production') throw new Error('This demo writes fictional data. Do not run it in production.');
process.env.AUTH_RATE_LIMIT_PER_MINUTE = '10000';
const quiet = console.log;
const say = (line = '') => quiet(line);
console.log = (...args: unknown[]) => (String(args[0]).startsWith('{"level"') ? undefined : quiet(...args));

const { answered, openScenario, palm, site } = await import('../apps/server/src/support-scenario');
const demo = await openScenario('support-demo');
try {
  const [owner, agent, colleague] = [await demo.join('owner'), await demo.join('member'), await demo.join('member')];
  const as = <T>(who: typeof owner, path: string, method = 'GET', body?: unknown, status = 200) =>
    answered<T>(demo.call(who, path, method, body), status);

  say('An admin sets the ticket link and what a customer may be told');
  await as(owner, '/support/settings', 'PATCH', {
    ticketUrlTemplate: 'https://support.example.test/tickets/{ticket}',
    customerPolicy: {
      actions: [
        {
          action: 'availability.changed',
          label: 'Room availability changed',
          fields: [{ field: 'rooms', label: 'Rooms available', show: 'number' }],
        },
      ],
    },
  });

  const lookup = await as<SupportLookupResponse>(agent, '/support/lookup', 'POST', { reference: 'nour@example.test' });
  for (const { tenant, environment, matched } of lookup.data)
    say(`\nThe email belongs to ${tenant.id} in ${environment} (matched ${matched.join(', ')})`);

  let current = await as<CaseDetail>(
    agent,
    '/cases',
    'POST',
    { title: 'Rooms disappeared', tenantId: palm.id, environment: 'production', record: site, ticketRef: 'SUP-1042' },
    201,
  );
  const path = `/cases/${current.id}`;
  say(`\nCase opened for ticket ${current.ticketRef}\n  case    ${current.url}\n  ticket  ${current.ticketUrl}`);
  say(`  another member opens the link: ${(await demo.call(colleague, path)).status}`);

  const found = await as<CaseSearchResponse>(agent, `${path}/search`, 'POST', { question: { id: 'changed', record: site } });
  say(`\nWhat changed on this website?\n  query   ${found.q}`);
  for (const event of found.data) say(`  ${event.timestamp}  ${event.action}  [${event.id}]`);

  const related = await as<RelatedEvidenceResponse>(agent, `${path}/related`, 'POST', { eventId: 'evt_rooms' });
  say('\nAround evt_rooms, as the events state it');
  say(`  caused by  ${related.causes.join(', ')}`);
  say(
    `  attempts   ${related.retry?.attempts.map((entry) => `${entry.attempt} ${entry.outcome}`).join(', ')}; no event for attempt ${related.retry?.missing.join(', ')}`,
  );

  current = await as<CaseDetail>(agent, `${path}/evidence`, 'POST', {
    revision: current.revision,
    set: ['evt_mapping', 'evt_rooms'].map((eventId) => ({ eventId, forCustomer: true })),
  });
  const internal = await as<InternalSummary>(agent, `${path}/summaries/internal`);
  say('\nFor the team');
  for (const fact of internal.facts)
    say(`  ${fact.action}: ${fact.settlement}${fact.causedBy ? `, caused by ${fact.causedBy}` : ''}  [${fact.eventId}]`);
  for (const gap of internal.gaps) say(`  gap     ${gap.text} [${gap.eventIds.join(', ')}]`);
  const customer = await as<CustomerSummary>(agent, `${path}/summaries/customer`);
  say(`\nFor the customer\n  ${customer.customer.text.replaceAll('\n', '\n  ')}`);
  say(`  (kept back for staff: ${customer.review.withheld.map((entry) => `${entry.eventId} ${entry.reason}`).join(', ')})`);

  const wrong = await demo.call(agent, `${path}/evidence`, 'POST', { revision: current.revision, set: [{ eventId: 'evt_oak' }] });
  say(`\nAdding another customer's event: ${wrong.status}`);
  current = await as<CaseDetail>(agent, `${path}/resolve`, 'POST', {
    revision: current.revision,
    outcome: 'cause_confirmed',
    evidenceIds: ['evt_rooms'],
  });
  current = await as<CaseDetail>(agent, `${path}/reopen`, 'POST', { revision: current.revision, note: 'It happened again.' });
  say(`Resolved, then reopened. History: ${current.history.map((entry) => entry.type).join(', ')}`);

  current = await as<CaseDetail>(agent, `${path}/grants`, 'PUT', {
    revision: current.revision,
    grants: [{ memberId: colleague.memberId, access: 'view' }],
  });
  say(`Shared with the other member: ${(await demo.call(colleague, path)).status}`);
  await as(agent, `${path}/grants`, 'PUT', { revision: current.revision, grants: [] });
  say(`Access removed: ${(await demo.call(colleague, path)).status}`);
} finally {
  await demo.close();
}
// The server modules keep their connections open.
process.exit(0);
