import { defineConfig } from 'tsdown';
export default defineConfig({
  entry: ['src/extension.ts'],
  format: 'cjs',
  dts: false,
  // The editor provides `vscode`. Everything else is in the one file, because the package has no node_modules.
  deps: { neverBundle: ['vscode'], alwaysBundle: ['jsonc-parser'] },
  // The CommonJS build of jsonc-parser hides its own requires from the bundler.
  inputOptions: { resolve: { mainFields: ['module', 'main'] } },
});
