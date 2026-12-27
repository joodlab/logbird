import { fileURLToPath } from 'node:url';
import type { Destination } from '@logbird/agents/links';
import type { AgentRunSummary, Uncertainty } from '@logbird/agents/read';
import type { ReadScope } from '@logbird/mcp';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

export interface Investigation {
  runs: AgentRunSummary[];
  otherEventIds: string[];
  events: { eventId: string; action: string; outcome: string; links: { kind: string; destination: string; url: string }[] }[];
  uncertainty: Uncertainty[];
}

/** Starts the MCP server as an AI client does: its own process, set up through its environment, spoken to over stdio. */
export async function openInvestigator(settings: { endpoint: string; readKey: string; scope: ReadScope; links?: Destination[] }) {
  const client = new Client({ name: 'example-investigator', version: '1' });
  const cli = fileURLToPath(new URL('../../packages/integrations/mcp/src/cli.ts', import.meta.url));
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', cli],
      cwd: fileURLToPath(new URL('.', import.meta.url)),
      env: {
        LOGBIRD_ENDPOINT: settings.endpoint,
        LOGBIRD_READ_KEY: settings.readKey,
        LOGBIRD_SCOPE: JSON.stringify(settings.scope),
        LOGBIRD_LINKS: JSON.stringify(settings.links ?? []),
      },
    }),
  );
  return {
    client,
    async ask<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { text: string }[])[0]?.text ?? '';
      if (result.isError) throw new Error(text);
      return JSON.parse(text) as T;
    },
    close: () => client.close(),
  };
}
