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
async function start(answer: (signal: AbortSignal) => Promise<Response>) {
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
  expect(fetched.mock.calls[0]?.[0]).toBe('/api/workspace/export');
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
  expect(document.body.textContent).toContain('The events of 2 projects are not included: they need export approval.');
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
