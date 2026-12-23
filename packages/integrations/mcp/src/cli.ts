#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { readConfig } from './config';
import { createMcpServer } from './server';

// stdout carries the protocol, so everything for a person goes to stderr.
try {
  const options = readConfig(process.env);
  // Built once here so a bad setting stops the process before a client connects.
  createMcpServer(options);
  serveStdio(() => createMcpServer(options), {
    onerror: (error) => console.error(`logbird-mcp: ${error.name}`),
  });
} catch (error) {
  console.error(`logbird-mcp: ${error instanceof Error ? error.message : 'could not start'}`);
  process.exitCode = 1;
}
