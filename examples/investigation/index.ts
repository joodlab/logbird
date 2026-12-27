import type { EvidenceRef, FieldState, RecordRef, RecordState } from '@logbird/investigation';
import type { RecoveryResult } from '@logbird/investigation/recovery';
import { Logbird } from '@logbird/sdk';
import { fixtureServer } from './fixture-server';
import { type Deployment, investigate } from './investigate';
import { scenario } from './scenario';

/** Without LOGBIRD_URL the example answers its own reads. With it, the events go to that project through the SDK. */
function deployment(): { target: Deployment; start: Date; run: string } {
  const { LOGBIRD_URL: endpoint, LOGBIRD_INGEST_KEY: apiKey, LOGBIRD_READ_KEY: readKey } = process.env;
  if (!endpoint) {
    const server = fixtureServer();
    // The clock the stand-in stamps on what it receives: each batch an hour after the last.
    let clock = Date.parse('2026-11-03T09:00:00.000Z');
    const send: Deployment['send'] = (events) => server.receive(events, new Date((clock += 3_600_000)));
    return { target: { reader: server.reader, send }, start: new Date('2026-11-02T08:00:00.000Z'), run: 'demo' };
  }
  if (!apiKey || !readKey) throw new Error('LOGBIRD_URL also needs LOGBIRD_INGEST_KEY and LOGBIRD_READ_KEY of a disposable project');
  const failures: Error[] = [];
  const client = new Logbird({ endpoint, apiKey, onError: (error) => failures.push(error) });
  const send: Deployment['send'] = async (events) => {
    for (const event of events) client.track(event);
    await client.flush();
    if (failures[0]) throw failures[0];
  };
  return { target: { reader: { endpoint, readKey }, send }, start: new Date(Date.now() - 86_400_000), run: Date.now().toString(36) };
}

const heading = (text: string) => console.log(`\n${text}\n${'-'.repeat(text.length)}`);
const name = (record: RecordRef) => `${record.type}:${record.id}`;
const cite = (refs: readonly EvidenceRef[]) =>
  refs.map((ref) => (ref.kind === 'event' ? ref.eventId : `${ref.source} ${ref.checkpointId}`)).join(', ');
function show(state: FieldState): string {
  if (state.status === 'known') return 'text' in state.value ? state.value.text : state.value.kind.replace('_', ' ');
  if (state.status === 'conflicting')
    return `conflicting: ${state.candidates.map((value) => (value === null || value === 'hidden' ? (value ?? '?') : 'text' in value ? value.text : value.kind)).join(' or ')}`;
  if (state.status === 'hidden') return 'hidden by the producer';
  const last =
    state.status === 'unconfirmed' && state.lastStated !== 'hidden' && 'text' in state.lastStated ? `, last stated ${state.lastStated.text}` : '';
  return `${state.status}${last} (${state.reasons.join(', ')})`;
}
function print(title: string, state: RecordState) {
  console.log(`${title}: ${state.status}, version ${state.version ?? 'not established'}`);
  for (const field of state.fields) console.log(`  ${field.field}: ${show(field)}  [${cite(field.evidence)}]`);
  for (const gap of state.gaps) console.log(`  gap: ${JSON.stringify(gap)}`);
}
function outcome(result: RecoveryResult): string {
  if (result.status === 'refused') return `refused at ${result.stage}: ${result.reasons.join('; ')}`;
  if (result.status === 'committed') return `committed as version ${result.version}, read back: ${result.readBack}`;
  if (result.status === 'ready')
    return `ready, nothing written${result.unacceptedConflicts.length ? `, conflicts to accept: ${result.unacceptedConflicts.join(', ')}` : ''}`;
  return `${result.status}: ${result.reason}`;
}

const { target, start, run } = deployment();
const day = scenario(start, run);
const found = await investigate(target, day);

heading('What was read');
console.log(
  `tenant ${day.scope.tenant}, environment ${day.scope.environment}, ${found.evidence.events.size} events, history from ${found.evidence.horizon?.oldestEventAt}`,
);
for (const read of found.evidence.reads)
  console.log(
    `  ${read.selector.kind.padEnd(9)} ${read.complete ? 'complete' : `incomplete (${read.reason})`} ${read.range ? `${read.range.from} to ${read.range.to}` : 'by id'}`,
  );

heading('Why booking 501 is wrong');
console.log(`${cite([found.cause.event])} <- ${found.cause.causes.map((ref) => cite([ref])).join(' <- ')} (${found.cause.end.kind})`);
for (const field of found.beforeAndAfter.fields)
  console.log(
    `  ${field.field}: ${show(field.from)} -> ${show(field.to)} (${field.result})${field.changedBy.map((by) => ` by version ${by.version} [${cite(by.evidence)}]`).join('')}`,
  );

heading('What the rate change touched');
for (const { record, links } of found.impact.records)
  console.log(`  ${name(record)}: ${links.map((link) => `${link.relation} ${link.effect} [${cite([link.event])}]`).join('; ')}`);

heading('The rate after the import');
print(`As known at ${found.knownThen}`, found.rateThen);
print('As known now', found.rateNow);

heading('Records that cannot be settled');
print('Room block with concurrent edits', found.block);
print('Guest with an unacknowledged write', found.guestNow);

heading('One check-in, two records');
for (const { record, links } of found.checkIn.records)
  console.log(`  ${name(record)}: ${links.map((link) => `${link.relation} ${link.effect}`).join('; ')}`);
print('Folio at version 6', found.folioCharged);
print('Room', found.roomNow);

heading('Recovery of booking 501');
for (const step of found.plan.steps)
  console.log(`  plan: ${step.field} ${JSON.stringify(step.from)} -> ${JSON.stringify(step.to)} [${cite(step.evidence)}]`);
const { afterRollback, ...results } = found.recovery;
for (const [step, result] of Object.entries(results)) console.log(`  ${step}: ${outcome(result)}`);
console.log(`  (after the rollback the store still held version ${afterRollback.version})`);
print('Booking 501 read back from its history', found.recovered);

heading('Recovery of booking 502');
for (const conflict of found.contested.conflicts) console.log(`  conflict: ${conflict.id} [${cite(conflict.evidence)}]`);
console.log(`  dry run: ${outcome(found.contestedDryRun)}`);

heading('Recovery of the room block and the folio');
for (const conflict of found.block2a.conflicts) console.log(`  room block conflict: ${conflict.id} [${cite(conflict.evidence)}]`);
const { order, ...attempts } = found.folioRecovery;
console.log(`  folio balance, to accept: ${order.join(', ')}`);
for (const [step, result] of Object.entries(attempts)) console.log(`  ${step}: ${outcome(result)}`);
