// Type-checks the entry points that need an optional peer, and the rest of @logbird/embed, as an application would use
// them. tests/npm-consumer/no-peers.mjs loads the packages without those peers.
import { createViewerClient, describeChange, tokenFromUrl, type ViewerToken } from '@logbird/embed';
import { defineHistoryElement, type HistoryOptions, type MountedHistory, mountHistory } from '@logbird/embed/dom';
import { LogbirdHistory, useHistory } from '@logbird/embed/react';
import { createViewerToken } from '@logbird/embed/server';
import { LogbirdHistory as VueHistory, useHistory as useVueHistory } from '@logbird/embed/vue';
import { createOutbox, type PrismaSqlClient } from '@logbird/outbox';
import { type OutboxWaker, startOutboxWorker } from '@logbird/outbox/bullmq';
import { h } from 'vue';

const client = createViewerClient({ endpoint: 'https://audit.example.invalid', getToken: tokenFromUrl('/history-token') });
const options: HistoryOptions = { client, view: { kind: 'record', record: { type: 'article', id: 'art_1' } }, locale: 'ar' };
export const mount = (container: Element): MountedHistory => mountHistory(container, options);
export const define = () => defineHistoryElement('app-history');
export const token = (): Promise<ViewerToken> =>
  createViewerToken({ endpoint: 'https://audit.example.invalid', readKey: 'lb_read_fictional', scope: { tenantId: 'biz_1', mask: ['ip'] } });

export function ReactPage() {
  const { events, loadMore } = useHistory(client, { kind: 'activity' });
  return (
    <main>
      <LogbirdHistory {...options} className="history" />
      <button onClick={() => void loadMore()} type="button">
        {events.flatMap((event) => event.changes.map((change) => describeChange(change).type)).join(' ')}
      </button>
    </main>
  );
}
export const vuePage = () => h(VueHistory, { options });
export const useActorStatus = () => useVueHistory(client, { kind: 'actor', actorId: 'usr_1' }).state.value.status;

export const worker = (db: PrismaSqlClient): Promise<OutboxWaker> =>
  startOutboxWorker(createOutbox({ db }), { connection: { host: '127.0.0.1', port: 6379 }, prefix: '{bookings}' });
