// A server built with the v2 SDK (`@modelcontextprotocol/server`) and served
// with serveStdio, which answers both the 2026-07-28 revision and the legacy
// `initialize` handshake from one entry point. Spawned over stdio by the MCP
// compatibility tests.
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';

function createServer() {
  const server = new McpServer(
    { name: 'modern-fixture', version: '2.0.0' },
    { instructions: 'Modern fixture instructions.' },
  );
  server.registerTool(
    'echo',
    { description: 'Echo text', inputSchema: z.object({ text: z.string() }) },
    async ({ text }) => ({ content: [{ type: 'text', text: `echo:${text}` }] }),
  );
  server.registerTool(
    'ask_city',
    { description: 'Asks the user for a city through elicitation', inputSchema: z.object({}) },
    async (_args, ctx) => {
      const result = await ctx.mcpReq.elicitInput({
        mode: 'form',
        message: 'Which city?',
        requestedSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      });
      if (result.action !== 'accept') return { content: [{ type: 'text', text: `elicitation ${result.action}` }] };
      return { content: [{ type: 'text', text: `city:${result.content?.city}` }] };
    },
  );
  return server;
}

serveStdio(createServer);
