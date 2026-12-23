import { defineConfig } from 'tsdown';
export default defineConfig({ entry: ['src/index.ts', 'src/collect.ts', 'src/recovery.ts'], format: 'esm', dts: true });
