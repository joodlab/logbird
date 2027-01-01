import { addAbortSignal, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { ZipFile } from 'yazl';

const CHUNK_BYTES = 64 * 1024;
export type Archive = { zip: ZipFile; signal: AbortSignal };

/** One compressor write per row would dominate a large export. */
export async function* coalesce(body: ReadableStream<Uint8Array>) {
  let parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    parts.push(chunk);
    size += chunk.byteLength;
    if (size < CHUNK_BYTES) continue;
    yield Buffer.concat(parts);
    parts = [];
    size = 0;
  }
  if (size) yield Buffer.concat(parts);
}

/**
 * Resolves once the file is read to its end, so files are exported one at a time and only as fast as the client reads.
 * Nothing may hold a file after that: the abort signal and the archive live until the whole download ends.
 */
export async function addFile({ zip, signal }: Archive, path: string, content: Readable) {
  // Removes its own listener when the stream ends.
  addAbortSignal(signal, content);
  const read = finished(content, { writable: false });
  // yazl keeps this callback for every entry until the archive ends, so it must let go of the stream it hands over.
  let waiting: Readable | null = content;
  zip.addReadStreamLazy(path, (ready) => {
    const stream = waiting;
    waiting = null;
    if (stream) ready(null, stream);
  });
  await read;
}

export const addJson = (archive: Archive, path: string, value: unknown) =>
  addFile(archive, path, Readable.from([Buffer.from(`${JSON.stringify(value, null, 2)}\n`)]));
