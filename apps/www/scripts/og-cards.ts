import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { createElement as h } from 'react';
import satori from 'satori';

const require = createRequire(import.meta.url);
const font = (pkg: string, file: string) => readFile(resolve(dirname(require.resolve(`${pkg}/package.json`)), 'files', file));
const [regular, semibold, mono, logo] = await Promise.all([
  font('@fontsource/geist', 'geist-latin-400-normal.woff'),
  font('@fontsource/geist', 'geist-latin-600-normal.woff'),
  font('@fontsource/geist-mono', 'geist-mono-latin-400-normal.woff'),
  readFile(resolve(import.meta.dirname, '../public/brand/logbird-wordmark-dark.svg')),
]);
const WIDTH = 1200;
const HEIGHT = 630;
/** The card's border. Everything else stays inside it. */
const FRAME = { left: 20, top: 20, width: 1160, height: 590 };
/** The title and description share this column, left of the rows and above the site's address. */
const TEXT = { left: 64, top: 192, width: 650, bottom: 530 };
// Satori adds padding and borders to a box's width unless the box says otherwise.
const box = (style: Record<string, unknown>, ...children: Parameters<typeof h>[2][]) =>
  h('div', { style: { display: 'flex', boxSizing: 'border-box', ...style } }, ...children);

const rows = [1, 0.83, 0.67, 0.5, 0.35].map((opacity, index) =>
  box(
    {
      position: 'absolute',
      right: 64,
      top: 178 + index * 58,
      width: 360,
      height: 44,
      borderRadius: 10,
      border: `1px solid ${index === 0 ? '#818cf8' : '#242426'}`,
      background: index === 0 ? 'rgba(129,140,248,0.12)' : '#141416',
      alignItems: 'center',
      padding: '0 16px',
      gap: 14,
      opacity,
    },
    box({ width: 8, height: 8, borderRadius: 4, background: index === 0 ? '#818cf8' : '#a0a0a0' }),
    index === 0
      ? h('span', { style: { fontFamily: 'Geist Mono', fontSize: 20, color: '#ededed' } }, 'booking.cancelled')
      : box(
          { gap: 16, alignItems: 'center' },
          box({ width: 100, height: 6, borderRadius: 3, background: '#5c5c60' }),
          box({ width: 128, height: 6, borderRadius: 3, background: '#343438' }),
        ),
  ),
);

/** One card as a PNG. Throws when a word or a shape would leave its place, so no card is published with text cut off. */
export async function renderCard({ title, description }: { title: string; description: string }, host: string): Promise<Buffer> {
  const tree = box(
    { width: WIDTH, height: HEIGHT, background: '#0b0b0c', color: '#ededed', fontFamily: 'Geist', position: 'relative' },
    box({ position: 'absolute', ...FRAME, border: '1px solid #242426', borderRadius: 24 }),
    h('img', { src: `data:image/svg+xml;base64,${logo.toString('base64')}`, height: 40, style: { position: 'absolute', left: 64, top: 66 } }),
    box(
      { position: 'absolute', left: TEXT.left, top: TEXT.top, width: TEXT.width, flexDirection: 'column', wordBreak: 'break-word' },
      h('div', { style: { fontSize: 64, fontWeight: 600, letterSpacing: '-0.025em', lineHeight: 1.08 } }, title),
      h('div', { style: { marginTop: 24, fontSize: 28, color: '#a0a0a0', lineHeight: 1.35 } }, description),
    ),
    ...rows,
    h('span', { style: { position: 'absolute', left: 64, bottom: 52, fontFamily: 'Geist Mono', fontSize: 22, color: '#a0a0a0' } }, host),
  );
  const outside: string[] = [];
  const svg = await satori(tree, {
    width: WIDTH,
    height: HEIGHT,
    fonts: [
      { name: 'Geist', data: regular, weight: 400 },
      { name: 'Geist', data: semibold, weight: 600 },
      { name: 'Geist Mono', data: mono, weight: 400 },
    ],
    onNodeDetected({ left, top, width, height, textContent }) {
      if (width === WIDTH && height === HEIGHT) return;
      const text = textContent === title || textContent === description;
      const right = text ? TEXT.left + TEXT.width : FRAME.left + FRAME.width;
      const bottom = text ? TEXT.bottom : FRAME.top + FRAME.height;
      if (left < FRAME.left || top < FRAME.top || left + width > right || top + height > bottom)
        outside.push(
          `${textContent ?? 'a shape'} (${Math.round(left)},${Math.round(top)} to ${Math.round(left + width)},${Math.round(top + height)})`,
        );
    },
  });
  if (outside.length) throw new Error(`The social card "${title}" doesn't fit: ${outside.join('; ')}`);
  return new Resvg(svg).render().asPng();
}
