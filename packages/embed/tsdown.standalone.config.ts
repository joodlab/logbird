import { defineConfig } from 'tsdown';

// One script with everything inside, for pages without a bundler. It has no declarations: typed code imports the others.
export default defineConfig({
  entry: ['src/standalone.ts'],
  format: 'esm',
  dts: false,
  platform: 'browser',
  minify: true,
  clean: false,
  deps: { alwaysBundle: [/./] },
});
