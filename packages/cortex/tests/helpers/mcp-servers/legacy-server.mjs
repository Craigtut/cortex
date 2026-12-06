// A 2025-era MCP server built with the v1 SDK (`@modelcontextprotocol/sdk`),
// spawned over stdio by the MCP compatibility tests. It speaks only the
// `initialize` handshake, so it stands in for every server that predates
// protocol revision 2026-07-28.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const PAGE_SIZE = 3;
const object = { type: 'object', properties: {} };
const tools = [
  { name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'fails', description: 'Returns an isError result', inputSchema: object },
  { name: 'slow', description: 'Reports progress, then finishes', inputSchema: object },
  { name: 'hang', description: 'Never answers until cancelled', inputSchema: object },
  { name: 'crash', description: 'Exits the process mid-call', inputSchema: object },
  { name: 'big', description: 'Returns a large text result', inputSchema: { type: 'object', properties: { bytes: { type: 'number' } } } },
  { name: 'add_tool', description: 'Adds a tool and announces it', inputSchema: object },
];

const server = new Server(
  { name: 'legacy-fixture', version: '1.0.0' },
  { capabilities: { tools: { listChanged: true } }, instructions: 'Legacy fixture instructions.' },
);

server.setRequestHandler(ListToolsRequestSchema, async (request) => {
  // Paginated, so a client that reads only the first page misses tools.
  const start = Number(request.params?.cursor ?? 0);
  const page = tools.slice(start, start + PAGE_SIZE);
  const next = start + PAGE_SIZE;
  return next < tools.length ? { tools: page, nextCursor: String(next) } : { tools: page };
});

let cancelled = 0;
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args = {} } = request.params;
  switch (name) {
    case 'echo':
      return { content: [{ type: 'text', text: `echo:${args.text}` }] };
    case 'fails':
      return { content: [{ type: 'text', text: 'boom' }], isError: true };
    case 'slow': {
      const token = request.params._meta?.progressToken;
      for (let i = 1; i <= 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (token !== undefined) {
          await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: i, total: 3 } });
        }
      }
      return { content: [{ type: 'text', text: `slow done, cancelled so far: ${cancelled}` }] };
    }
    case 'hang':
      return new Promise((resolve) => {
        extra.signal.addEventListener('abort', () => {
          cancelled += 1;
          resolve({ content: [{ type: 'text', text: 'cancelled' }] });
        });
      });
    case 'crash':
      setTimeout(() => process.exit(1), 20);
      return new Promise(() => {});
    case 'big':
      return { content: [{ type: 'text', text: 'x'.repeat(Number(args.bytes ?? 0)) }] };
    case 'add_tool':
      if (!tools.some((tool) => tool.name === 'added')) {
        tools.push({ name: 'added', description: 'Added at runtime', inputSchema: object });
      }
      await server.sendToolListChanged();
      return { content: [{ type: 'text', text: 'added' }] };
    case 'added':
      return { content: [{ type: 'text', text: 'added ran' }] };
    default:
      throw new Error(`unknown tool ${name}`);
  }
});

await server.connect(new StdioServerTransport());
