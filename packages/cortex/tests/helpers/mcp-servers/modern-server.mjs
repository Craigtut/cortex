// A server built with the v2 SDK (`@modelcontextprotocol/server`) and served
// with serveStdio, which answers both the 2026-07-28 revision and the legacy
// `initialize` handshake from one entry point. Spawned over stdio by the MCP
// compatibility tests.
import { inputRequired, inputResponse, McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';

const citySchema = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };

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
    // input_required serves both eras: an in-band round on 2026-07-28, and
    // (through the SDK's legacy shim) a pushed elicitation/create on 2025.
    async (_args, ctx) => {
      const answer = inputResponse(ctx.mcpReq.inputResponses, 'city');
      if (answer.kind === 'missing') {
        return inputRequired({
          inputRequests: { city: inputRequired.elicit({ message: 'Which city?', requestedSchema: citySchema }) },
        });
      }
      if (answer.kind !== 'elicit' || answer.action !== 'accept') {
        return { content: [{ type: 'text', text: `elicitation ${answer.kind === 'elicit' ? answer.action : answer.kind}` }] };
      }
      return { content: [{ type: 'text', text: `city:${answer.content?.city}` }] };
    },
  );
  // Registering a tool on a connected McpServer announces tools/list_changed.
  server.registerTool(
    'add_tool',
    { description: 'Adds a tool and announces it', inputSchema: z.object({}) },
    async () => {
      server.registerTool(
        'added',
        { description: 'Added at runtime', inputSchema: z.object({}) },
        async () => ({ content: [{ type: 'text', text: 'added ran' }] }),
      );
      return { content: [{ type: 'text', text: 'added' }] };
    },
  );
  return server;
}

serveStdio(createServer);
