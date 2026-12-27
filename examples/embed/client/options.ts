import { createViewerClient, tokenFromUrl } from '@logbird/embed';
import type { HistoryOptions, HistoryView } from '@logbird/embed/dom';

export const container = document.querySelector<HTMLElement>('#app') as HTMLElement;
const params = new URLSearchParams(location.search);
const arabic = document.documentElement.lang === 'ar';

const actions: Record<string, string> = arabic
  ? { 'member.invited': 'دعوة عضو', 'sitemap.refreshed': 'تحديث خريطة الموقع' }
  : { 'member.invited': 'Member invited' };
const types: Record<string, string> = arabic
  ? { article: 'مقال', website: 'موقع', user: 'مستخدم' }
  : { article: 'Article', website: 'Website', user: 'User' };

/** `?view=` opens another view: record, actor, operation or event, each with its `id`. */
function viewFromUrl(): HistoryView {
  const id = params.get('id') ?? '';
  switch (params.get('view')) {
    case 'record':
      return { kind: 'record', record: { type: 'article', id: id || 'art_100' } };
    case 'actor':
      return { kind: 'actor', actorId: id || 'usr_lina' };
    case 'operation':
      return { kind: 'operation', operationId: id || 'op_publish' };
    case 'event':
      return { kind: 'event', eventId: id };
    default:
      return { kind: 'activity' };
  }
}

export const options: HistoryOptions = {
  client: createViewerClient({ endpoint: container.dataset.endpoint ?? '', getToken: tokenFromUrl('/history-token') }),
  view: viewFromUrl(),
  locale: document.documentElement.lang,
  heading: 1,
  labels: { action: (action) => actions[action], recordType: (type) => types[type] },
  categories: [
    { label: arabic ? 'المقالات' : 'Articles', actions: ['article.*'] },
    { label: arabic ? 'الأعضاء' : 'Members', actions: ['member.*'] },
  ],
};
