import { defineConfig } from 'oxlint';
import core from 'ultracite/oxlint/core';
import react from 'ultracite/oxlint/react';

// Keep the existing function, loop and import styles. Enforce correctness across
// every workspace, and the UI rules on React code, including the shared controls.
export default defineConfig({
  env: core.env,
  plugins: ['eslint', 'typescript', 'oxc', 'import', 'react', 'jsx-a11y'],
  categories: { correctness: 'error' },
  rules: {
    // React Compiler diagnostics are reviewed with React Doctor. The console uses
    // TanStack Virtual and mutable refs that the compiler cannot always analyze.
    'react/refs': 'warn',
    'react/purity': 'warn',
    'react/set-state-in-effect': 'warn',
    'react/incompatible-library': 'warn',
    'react/preserve-manual-memoization': 'warn',
    'react/exhaustive-deps': 'warn',
    'react/use-memo': 'warn',
    'jsx-a11y/prefer-tag-over-role': 'warn',
    'jsx-a11y/no-autofocus': 'warn',
    'jsx-a11y/control-has-associated-label': 'warn',
    'array-callback-return': core.rules['array-callback-return'],
    'no-eval': core.rules['no-eval'],
    'no-throw-literal': core.rules['no-throw-literal'],
    'no-duplicate-imports': core.rules['no-duplicate-imports'],
    'no-unneeded-ternary': core.rules['no-unneeded-ternary'],
    'react/jsx-key': react.rules['react/jsx-key'],
    'react/rules-of-hooks': react.rules['react/rules-of-hooks'],
    'jsx-a11y/alt-text': react.rules['jsx-a11y/alt-text'],
    'jsx-a11y/anchor-has-content': react.rules['jsx-a11y/anchor-has-content'],
  },
  overrides: [
    {
      files: ['packages/integrations/{nuxt,vue}/**', 'examples/{nuxt,vue}/**', 'tests/npm-consumer-adapters/src/adapters.ts'],
      rules: { 'react/rules-of-hooks': 'off' },
    },
  ],
  ignorePatterns: [
    ...core.ignorePatterns,
    '**/.tmp/**',
    '**/.nitro/**',
    '**/.tanstack/**',
    '**/bin/**',
    '**/obj/**',
    'experiments/{forge,hey-api}/{public,console}/**',
    'experiments/forge/*.input.json',
    'openapi/**',
  ],
});
