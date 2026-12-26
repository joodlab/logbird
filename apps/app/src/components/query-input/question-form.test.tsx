// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ExplorerQuestion } from '@/lib/query-questions';
import { QueryInput } from './query-input';

vi.mock(import('@tanstack/react-router'), async (original) => ({ ...(await original()), useNavigate: () => vi.fn() }));
vi.mock('@/lib/api/client', () => ({
  langParam: (lang: string) => (lang === 'sql' ? 'sql' : undefined),
  api: {
    fields: async () => ({ data: [], avgConformance: 0 }),
    suggest: async (_project: string, { field }: { field: string }) => ({ field, values: [], complete: true }),
    events: {
      facets: async (_project: string, { field }: { field: string }) => ({
        field,
        by: null,
        values: ['status', 'due date', 'a:b'].map((value, i) => ({ value, label: value, count: 9 - i })),
        otherCount: 0,
      }),
    },
  },
}));

let host: HTMLElement;
let root: Root;
const client = new QueryClient();
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 60)));

function render(props: Partial<Parameters<typeof QueryInput>[0]>) {
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <QueryInput lang="query" onSubmit={vi.fn()} projectId="fictional" range="24h" value="" {...props} />
      </QueryClientProvider>,
    ),
  );
}
const focusBar = async () => {
  act(() => host.querySelector('textarea')?.focus());
  await settle();
};
const options = () => [...host.querySelectorAll<HTMLElement>('[role="option"]')];
const choose = async (text: string) => {
  const option = options().find((item) => item.textContent?.includes(text));
  if (!option) throw new Error(`No option ${text}`);
  act(() => option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })));
  await settle();
};
const input = (label: string) => {
  const id = [...document.querySelectorAll('label')].find((item) => item.textContent === label)?.htmlFor;
  return document.getElementById(id ?? '') as HTMLInputElement;
};
const type = (el: HTMLInputElement, text: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
const search = async () => {
  const button = [...document.querySelectorAll('button')].find((item) => item.textContent === 'Search events');
  act(() => button?.click());
  await settle();
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  document.body.innerHTML = '';
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('offers questions in the main explorer only, and asks one that needs no input at once', async () => {
  render({});
  await focusBar();
  expect(options().some((item) => item.dataset.kind === 'question')).toBe(false);
  const onAsk = vi.fn<(question: ExplorerQuestion) => void>();
  render({ onAsk });
  await settle();
  await choose('What failed');
  expect(onAsk).toHaveBeenCalledExactlyOnceWith({ id: 'failures' });
});

it('opens the form for a question that needs a field, and names the missing one', async () => {
  const onAsk = vi.fn<(question: ExplorerQuestion) => void>();
  render({ onAsk });
  await focusBar();
  await choose('Who changed a field');
  await search();
  expect(onAsk).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('Enter a field.');
  expect(document.activeElement).toBe(input('Field'));
  type(input('Field'), 'status');
  type(input('From value'), 'approved');
  type(input('To value'), 'rejected');
  await search();
  expect(onAsk).toHaveBeenCalledExactlyOnceWith({ id: 'value_changed', field: 'status', before: 'approved', after: 'rejected' });
  expect(host.querySelector('textarea')?.value).toBe('change.before:"status:approved" AND change.after:"status:rejected"');
});

it('opens on the question already asked', async () => {
  render({ onAsk: vi.fn(), question: { id: 'did_action', action: 'invoice.send' }, value: 'action:"invoice.send"' });
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Ask a question"]')?.click());
  await settle();
  expect(input('Action').value).toBe('invoice.send');
});

it.each([
  { field: 'status', inserted: 'change.after:status:', caret: 20 },
  { field: 'due date', inserted: 'change.after:"due date:"', caret: 23 },
  { field: 'a:b', inserted: 'change.after:"a\\\\:b:"', caret: 20 },
])('completes the changed field $field and leaves the caret where its value goes', async ({ field, inserted, caret }) => {
  render({});
  await focusBar();
  const bar = host.querySelector('textarea') as HTMLTextAreaElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(bar, 'change.after:');
    bar.setSelectionRange(13, 13);
    bar.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
  await choose(field);
  expect(bar.value).toBe(inserted);
  expect(bar.selectionStart).toBe(caret);
});
