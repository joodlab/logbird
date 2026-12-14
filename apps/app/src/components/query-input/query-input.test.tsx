// @vitest-environment happy-dom
import { compileQuery } from '@logbird/clickhouse';
import { formatRecordTerm } from '@logbird/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { toast } from 'sonner';
import { expect, it, vi } from 'vitest';
import { QueryInput } from './query-input';

// The default `toast(...)` is a spy (its methods stay real) so a test can press a toast's Undo.
vi.mock(import('sonner'), async (original) => {
  const real = await original();
  return { ...real, toast: Object.assign(vi.fn(real.toast), real.toast) };
});
vi.mock(import('@tanstack/react-router'), async (original) => ({ ...(await original()), useNavigate: () => vi.fn() }));
// Editing opens the suggestion panel. Keep these keyboard and translation tests independent of a running API.
vi.mock('@/lib/api/client', () => ({
  api: {
    fields: async () => ({ data: [], avgConformance: 0 }),
    suggest: async (_project: string, { field }: { field: string }) => ({ field, values: [], complete: true }),
  },
}));

it.each([
  {
    name: 'record pair',
    value: 'record: page:7',
    sql: "(has(target_ids, '7') AND arrayExists((t, i) -> t = 'page' AND i = '7', target_types, target_ids))",
  },
  { name: 'unsupported record syntax', value: 'record:!page:7', message: 'no exact SQL translation' },
  { name: 'free text', value: 'free text', message: 'no exact SQL translation' },
  { name: 'unfinished presence operand', value: '_exists_:"record', message: 'no exact SQL translation' },
  { name: 'invalid bare presence operand', value: '_exists_:record:page', message: 'no exact SQL translation' },
  {
    name: 'long record group',
    value: `record:(${Array.from({ length: 50 }, (_, i) => `p:${i + 1}`).join(' OR ')})`,
    message: '4096-byte SQL limit',
  },
  { name: 'multibyte record ID', value: `record:p:${'🦜'.repeat(600)}`, message: '4096-byte SQL limit' },
])('switches to SQL only with a usable translation of $name', ({ value, sql, message }) => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const submit = vi.fn();
  const error = vi.spyOn(toast, 'error').mockImplementation(() => 'translation-error');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <QueryInput allowSql lang="query" onSubmit={submit} projectId="fictional" range="24h" value={value} />
        </QueryClientProvider>,
      ),
    );
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent === 'SQL');
    expect(button).toBeDefined();
    act(() => button?.click());
    if (message) {
      expect(submit).not.toHaveBeenCalled();
      expect(host.querySelector('textarea')?.value).toBe(value);
      expect(host.querySelector('textarea')?.getAttribute('aria-label')).toBe('Query');
      expect(error).toHaveBeenCalledWith('Could not switch to SQL', { description: expect.stringContaining(message) });
    } else {
      expect(submit).toHaveBeenCalledExactlyOnceWith(sql, 'sql');
      expect(error).not.toHaveBeenCalled();
    }
  } finally {
    act(() => root.unmount());
    client.clear();
    host.remove();
    error.mockRestore();
    vi.unstubAllGlobals();
  }
});

it.each([
  { name: 'a generated CR', separator: '\r', legacy: false },
  { name: 'a generated CRLF', separator: '\r\n', legacy: false },
  { name: 'a saved literal CR', separator: '\r', legacy: true },
])('preserves $name when editing and copying a record selector into a fresh editor', ({ separator, legacy }) => {
  const id = `A${separator}B* and \\r`;
  const visible = formatRecordTerm('page', id);
  const value = legacy ? visible.replace('\\r', '\r') : visible;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const submit = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    const render = (query: string, key: string) => {
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <QueryInput key={key} lang="query" onSubmit={submit} projectId="fictional" range="24h" value={query} />
          </QueryClientProvider>,
        ),
      );
      const input = host.querySelector('textarea');
      if (!input) throw new Error('Missing query editor');
      return input;
    };
    const input = render(value, 'source');
    expect(input.value).toBe(visible);
    expect(input.value).not.toContain('\r');
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    const edit = (target: HTMLTextAreaElement, text: string, caret: number) =>
      act(() => {
        setNativeValue?.call(target, text);
        target.setSelectionRange(caret, caret);
        target.dispatchEvent(new Event('input', { bubbles: true }));
      });
    const prefix = 'outcome:success ';
    edit(input, prefix + visible, prefix.length);
    const suffix = ' action:booked';
    edit(input, prefix + visible + suffix, prefix.length + visible.length + suffix.length);

    // happy-dom has no default clipboard action. Emulate the browser copying the selected textarea text.
    input.setSelectionRange(prefix.length, prefix.length + visible.length);
    const selected = input.value.slice(input.selectionStart, input.selectionEnd);
    const fresh = render('', 'destination');
    expect(fresh.value).toBe('');
    edit(fresh, selected, selected.length);
    act(() => fresh.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ctrlKey: true, key: 'Enter' })));
    expect(submit).toHaveBeenCalledExactlyOnceWith(visible, 'query');
    expect(compileQuery(submit.mock.calls[0]?.[0])).toEqual(compileQuery(value));
    expect(compileQuery(submit.mock.calls[0]?.[0]).params).toMatchObject({ recordId0: id });
  } finally {
    act(() => root.unmount());
    client.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('runs a query the parser accepts as typed: IME Enter is ignored, and the offered filter applies only by choice, with Undo', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const submit = vi.fn();
  vi.mocked(toast).mockClear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <QueryInput lang="query" onSubmit={submit} projectId="fictional" range="24h" value="" />
        </QueryClientProvider>,
      ),
    );
    const input = host.querySelector('textarea') as HTMLTextAreaElement;
    const typed = '  action=booked ';
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, typed);
      input.setSelectionRange(typed.length, typed.length);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const press = (init: KeyboardEventInit, keyCode?: number) =>
      act(() => {
        const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', ...init });
        if (keyCode) Object.defineProperty(event, 'keyCode', { value: keyCode });
        input.dispatchEvent(event);
      });
    // Confirming an IME candidate is not running the query.
    press({ isComposing: true });
    press({}, 229);
    expect(submit).not.toHaveBeenCalled();
    // Plain Enter runs exactly what was typed, spaces included, and offers the filter beside the bar.
    press({});
    expect(submit).toHaveBeenLastCalledWith(typed, 'query');
    expect(host.querySelector('[data-testid="query-conversion"]')?.textContent).toContain('action:booked');
    // Alt+Enter applies the offered filter; the toast's Undo restores what was typed.
    press({ altKey: true });
    expect(submit).toHaveBeenLastCalledWith('action:booked', 'query');
    const undo = (vi.mocked(toast).mock.calls.at(-1)?.[1] as { action?: { onClick: () => void } } | undefined)?.action;
    expect(undo).toBeDefined();
    act(() => undo?.onClick());
    expect(submit).toHaveBeenLastCalledWith(typed, 'query');
  } finally {
    act(() => root.unmount());
    client.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
});
