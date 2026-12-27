import type { Destination } from '@logbird/agents/links';
import { Logbird, uuidv7 } from '@logbird/sdk';
import { startFictionalLogbird } from './fictional-logbird';
import { type Investigation, openInvestigator } from './investigator';
import { playScenario } from './scenario';

const LINKS: Destination[] = [
  { type: 'clickstack', url: 'https://clickstack.example.test', traceSource: 'Traces' },
  { type: 'sentry', organization: 'example-hotel', project: 'rates' },
  { type: 'github', repository: 'example-hotel/rates' },
];

// A new tenant for each run keeps runs apart on a real server.
const tenantId = `hotel-palm-${uuidv7()}`;
const { LOGBIRD_URL, LOGBIRD_INGEST_KEY, LOGBIRD_READ_KEY } = process.env;
const real = LOGBIRD_URL && LOGBIRD_INGEST_KEY && LOGBIRD_READ_KEY;
const fictional = real ? undefined : await startFictionalLogbird(tenantId);
const server = fictional ?? { endpoint: LOGBIRD_URL as string, ingestKey: LOGBIRD_INGEST_KEY as string, readKey: LOGBIRD_READ_KEY as string };

const client = new Logbird({ endpoint: server.endpoint, apiKey: server.ingestKey });
const played = await playScenario(client, tenantId);
await client.shutdown();

const investigator = await openInvestigator({ endpoint: server.endpoint, readKey: server.readKey, scope: { tenantId }, links: LINKS });
try {
  for (const operationId of [played.approved, played.denied]) print(await investigator.ask<Investigation>('investigate_operation', { operationId }));
  console.log(
    `\nIn the hotel's own store: ${[...played.hotel.rates].map(([id, { price, version }]) => `${id} ${price} (version ${version})`).join(', ')}`,
  );
} finally {
  await investigator.close();
  await fictional?.close();
}

function print({ runs, events, uncertainty }: Investigation) {
  for (const run of runs) {
    console.log(`\n${run.request?.type} asked by ${run.requestedBy?.name}: ${run.outcome}`);
    console.log(`  agent     ${run.agent.id} ${run.agent.version}, ${run.model?.id} ${run.model?.version}`);
    for (const approval of run.approvals)
      for (const { decision, by, reasonCode, eventId } of approval.decisions)
        console.log(`  approval  ${decision} by ${by?.name}${reasonCode ? ` (${reasonCode})` : ''} [${eventId}]`);
    for (const call of run.toolCalls) {
      const tried = call.attempts.map(({ outcome, error }) => (error?.code ? `${outcome} ${error.code}` : outcome)).join(', then ');
      console.log(`  tool      ${call.tool}: ${tried || `did not run (${call.denial?.reasonCode})`}; approval ${call.approval.status}`);
    }
    for (const { record, state, confirmedBy, eventId } of run.outputs)
      console.log(`  output    ${record?.type} ${record?.id}: ${state}, confirmed by ${confirmedBy} [${eventId}]`);
    const { measured, estimated } = run.cost;
    console.log(
      `  cost      measured ${measured ? `${measured.amount} ${measured.currency}` : 'not recorded'}, estimated ${estimated?.amount} ${estimated?.currency}`,
    );
    for (const { code, message } of run.uncertainty) console.log(`  open      ${code}: ${message}`);
  }
  const links = new Map(events.flatMap((event) => event.links).map((link) => [`${link.destination} ${link.kind}`, link.url]));
  for (const [name, url] of links) console.log(`  link      ${name}: ${url}`);
  console.log(`  limits    ${uncertainty.map(({ code }) => code).join(', ')}`);
}
