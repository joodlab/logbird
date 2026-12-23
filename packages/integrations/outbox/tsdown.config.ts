import { defineConfig } from 'tsdown';
export default defineConfig({ entry: ['src/index.ts', 'src/bullmq.ts'], format: 'esm', dts: true, deps: { neverBundle: [/^@logbird\//, 'bullmq'] } });
