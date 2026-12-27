import type { NextConfig } from 'next';

const config: NextConfig = {
  // Node-only libraries: loaded at runtime instead of bundled.
  serverExternalPackages: ['bullmq', 'pg'],
  // `next dev` would otherwise add its own section to AGENTS.md.
  agentRules: false,
};

export default config;
