import { defineConfig } from 'tsdown';
export default defineConfig({
  entry: ['src/index.ts', 'src/read.ts', 'src/links.ts'],
  format: 'esm',
  dts: true,
  deps: { neverBundle: [/^@logbird\//] },
});
