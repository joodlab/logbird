import { defineConfig } from 'oxfmt';
import ultracite from 'ultracite/oxfmt';

export default defineConfig({
  ...ultracite,
  printWidth: 150,
  singleQuote: true,
  trailingComma: 'all',
  sortImports: false,
  sortPackageJson: false,
  sortTailwindcss: false,
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    '**/.tmp/**',
    '**/.nitro/**',
    '**/.tanstack/**',
    '**/bin/**',
    '**/obj/**',
    '**/*.md',
    '**/*.mdx',
    '**/*.{yaml,yml,html}',
    'experiments/{forge,hey-api}/{public,console}/**',
    'experiments/forge/*.input.json',
    'sdks/dotnet/tests/**/Fixtures/*.json',
    'openapi/**',
  ],
});
