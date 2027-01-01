// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Toaster, toast } from 'sonner';
import { afterEach, expect, it, vi } from 'vitest';
import { ExportWorkspaceSection } from './export-workspace';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
const settle = (ms = 30) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const button = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;
async function start(answer: (signal: AbortSignal) => Promise<Response>, asks = true) {
  const fetched = vi.fn((_url: string, init: RequestInit) => answer(init.signal as AbortSignal));
  vi.stubGlobal('fetch', fetched);
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      <>
        <ExportWorkspaceSection />
        <Toaster />
      </>,
    ),
  );
  act(() => button('Export workspace').click());
  await settle();
  expect(fetched.mock.calls.map(([url]) => url)).toEqual(asks ? ['/api/workspace/export'] : []);
}
afterEach(async () => {
  act(() => toast.dismiss());
  await settle(400);
  act(() => root?.unmount());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const headers = { 'X-Logbird-Export-Id': 'f1ca922f-e899-468f-a065-dc23cc43265e', 'X-Logbird-Excluded-Projects': '2' };

it('saves the archive and says how many projects it leaves out', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:qa');
  let saved = '';
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved = this.download;
  });
  await start(async () => new Response('zip', { headers }));
  expect(saved).toBe('logbird-workspace-f1ca922f-e899-468f-a065-dc23cc43265e.zip');
  expect(document.body.textContent).toContain('Events from 2 projects need approval and were skipped.');
  expect(button('Export workspace').disabled).toBe(false);
});

it('saves nothing when the download breaks off', async () => {
  const save = vi.spyOn(URL, 'createObjectURL');
  const broken = new ReadableStream({ pull: (controller) => controller.error(new Error('reset')) });
  await start(async () => new Response(broken, { headers }));
  expect(save).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('no file was saved');
});

it('shows why the server refused, and can be canceled while it prepares', async () => {
  const error = { code: 'export_busy', message: 'An export is already running. Finish or cancel it, then retry.' };
  await start(async () => new Response(JSON.stringify({ error }), { status: 429, headers: { 'content-type': 'application/json' } }));
  expect(document.body.textContent).toContain('An export is already running');
  vi.stubGlobal(
    'fetch',
    (_url: string, init: RequestInit) => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
  );
  act(() => button('Export workspace').click());
  await settle();
  act(() => button('Cancel').click());
  await settle();
  expect(document.body.textContent).toContain('Workspace export canceled');
});

/** The browser's save dialog and the file it creates: empty until a completed write replaces its contents. */
function picker({ before = '', fail }: { before?: string; fail?: Error } = {}) {
  const disk = { content: before, removed: false, aborted: false };
  const pick = vi.fn(async () => ({
    createWritable: async () => {
      if (fail) throw fail;
      let draft = '';
      return new WritableStream<Uint8Array>({
        write: (chunk) => {
          draft += new TextDecoder().decode(chunk);
        },
        close: () => {
          disk.content = draft;
        },
        abort: () => {
          disk.aborted = true;
        },
      });
    },
    getFile: async () => new File([disk.content], 'export.zip'),
    remove: async () => {
      disk.removed = true;
    },
  }));
  vi.stubGlobal('showSaveFilePicker', pick);
  return { disk, pick };
}
const stream = (pull: (controller: ReadableStreamDefaultController<Uint8Array>) => void) => new ReadableStream<Uint8Array>({ pull });

it('writes straight to the chosen file, without holding the archive in memory', async () => {
  const { disk, pick } = picker();
  const memory = vi.spyOn(URL, 'createObjectURL');
  let sent = 0;
  const body = stream((controller) => (sent++ < 3 ? controller.enqueue(new TextEncoder().encode(`part${sent} `)) : controller.close()));
  await start(async () => {
    expect(pick).toHaveBeenCalledOnce();
    return new Response(body, { headers });
  });
  expect(disk).toEqual({ content: 'part1 part2 part3 ', removed: false, aborted: false });
  expect(memory).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('Events from 2 projects need approval');
});

it('leaves no partial file when the download breaks off', async () => {
  const { disk } = picker();
  let sent = 0;
  const body = stream((controller) => (sent++ ? controller.error(new Error('reset')) : controller.enqueue(new Uint8Array([80, 75]))));
  await start(async () => new Response(body, { headers }));
  expect(disk).toEqual({ content: '', removed: false, aborted: true });
  expect(document.body.textContent).toContain('no file was saved');
  expect(document.body.textContent).not.toContain('Workspace export ready');
});

it('cancels while it writes, and keeps what the chosen file held before', async () => {
  const { disk } = picker({ before: 'last year' });
  let signal: AbortSignal | undefined;
  await start(async (given) => {
    signal = given;
    return new Response(
      stream(() => undefined),
      { headers },
    );
  });
  expect(document.body.textContent).toContain('Downloading workspace export');
  act(() => button('Cancel').click());
  await settle();
  expect(signal?.aborted).toBe(true);
  expect(disk).toEqual({ content: 'last year', removed: false, aborted: true });
  expect(document.body.textContent).toContain('Workspace export canceled');
  expect(button('Export workspace').disabled).toBe(false);
});

it('leaves an existing empty file alone when the server refuses', async () => {
  const { disk } = picker();
  const error = { code: 'export_busy', message: 'An export is already running. Finish or cancel it, then retry.' };
  await start(async () => new Response(JSON.stringify({ error }), { status: 429, headers: { 'content-type': 'application/json' } }));
  expect(disk).toEqual({ content: '', removed: false, aborted: true });
  expect(document.body.textContent).toContain('An export is already running');
});

it('asks the server for nothing when the dialog is closed or the file cannot be written', async () => {
  const fetched = vi.fn();
  const refuse = async () => {
    fetched();
    return new Response();
  };
  const { disk } = picker({ fail: new DOMException('locked', 'NoModificationAllowedError') });
  await start(refuse, false);
  expect(document.body.textContent).toContain('could not write to that file');
  expect(disk.removed).toBe(false);
  vi.stubGlobal('showSaveFilePicker', async () => {
    throw new DOMException('closed', 'AbortError');
  });
  act(() => button('Export workspace').click());
  await settle();
  expect(fetched).not.toHaveBeenCalled();
  expect(button('Export workspace').disabled).toBe(false);
});

it('downloads through memory when the browser blocks its save dialog', async () => {
  vi.stubGlobal('showSaveFilePicker', async () => {
    throw new DOMException('blocked', 'SecurityError');
  });
  const memory = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:qa');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  await start(async () => new Response('zip', { headers }));
  expect(memory).toHaveBeenCalledOnce();
  expect(document.body.textContent).toContain('Workspace export ready');
});

it('does not report a missing archive as a successful download', async () => {
  const { disk } = picker({ before: 'existing archive' });
  await start(async () => new Response(null, { status: 204 }));
  expect(disk).toEqual({ content: 'existing archive', removed: false, aborted: true });
  expect(document.body.textContent).toContain('Workspace export failed');
});
