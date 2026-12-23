import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/dom.ts', 'src/react.tsx', 'src/vue.ts', 'src/server.ts'],
  format: 'esm',
  dts: true,
  external: [/^@logbird\/sdk/, 'react', 'vue'],
});
