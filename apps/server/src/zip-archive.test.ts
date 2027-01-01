import { getEventListeners } from 'node:events';
import { Readable } from 'node:stream';
import { setImmediate as turn } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { ZipFile } from 'yazl';
import { addFile, addJson } from './zip-archive';

setFlagsFromString('--expose_gc');
const collect = runInNewContext('gc') as () => void;
function open() {
  const stop = new AbortController();
  const zip = new ZipFile();
  return { stop, zip, archive: { zip, signal: stop.signal }, listeners: () => getEventListeners(stop.signal, 'abort').length };
}

it('releases each of many files once it is read, while the archive is still open', async () => {
  const { zip, archive, listeners } = open();
  let bytes = 0;
  zip.outputStream.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
  });
  const files: WeakRef<Readable>[] = [];
  const add = async (n: number) => {
    const content = Readable.from([Buffer.alloc(64 * 1024, n)]);
    files.push(new WeakRef(content));
    await addFile(archive, `projects/${n}.jsonl`, content);
  };
  for (let n = 0; n < 300; n++) await add(n);
  expect(listeners()).toBe(0);
  for (let n = 0; n < 5; n++) {
    await turn();
    collect();
  }
  // The last file or two can still be in the compressor.
  expect(files.filter((file) => file.deref()).length).toBeLessThan(5);
  await addJson(archive, 'manifest.json', { v: 1 });
  const ended = new Promise((resolve) => zip.outputStream.once('end', resolve));
  zip.end();
  await ended;
  expect(bytes).toBeGreaterThan(0);
});

it('stops the file being read on abort, and leaves no listener behind', async () => {
  const { stop, zip, archive, listeners } = open();
  zip.outputStream.resume();
  let closed = false;
  async function* endless() {
    try {
      while (true) {
        await turn();
        yield Buffer.alloc(1024);
      }
    } finally {
      closed = true;
    }
  }
  const adding = addFile(archive, 'events.jsonl', Readable.from(endless()));
  expect(listeners()).toBe(1);
  setTimeout(() => stop.abort(), 20);
  await expect(adding).rejects.toMatchObject({ name: 'AbortError' });
  await expect.poll(() => closed).toBe(true);
  expect(listeners()).toBe(0);
  await expect(addJson(archive, 'manifest.json', {})).rejects.toMatchObject({ name: 'AbortError' });
});

it('leaves no listener behind when a file fails', async () => {
  const { zip, archive, listeners } = open();
  zip.outputStream.resume();
  async function* broken() {
    yield Buffer.from('{}\n');
    throw new Error('storage failed');
  }
  await expect(addFile(archive, 'events.jsonl', Readable.from(broken()))).rejects.toThrow('storage failed');
  expect(listeners()).toBe(0);
});
