import { defineConfig } from 'vitest/config';
// Each check starts the CLI in its own process, up to three in one test.
export default defineConfig({ test: { testTimeout: 30_000 } });
