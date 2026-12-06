/**
 * An in-process Streamable HTTP MCP server for the compatibility tests: the
 * v2 SDK's createMcpHandler behind a plain node:http listener, with an
 * optional bearer-token check in front of it.
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';

export interface TestHttpServer {
  url: string;
  /** Authorization headers the server received, in order. */
  authorizations: Array<string | undefined>;
  close(): Promise<void>;
}

function createMcp(): McpServer {
  const server = new McpServer({ name: 'http-fixture', version: '1.0.0' });
  server.registerTool(
    'echo',
    { description: 'Echo text', inputSchema: z.object({ text: z.string() }) },
    async ({ text }) => ({ content: [{ type: 'text', text: `echo:${text}` }] }),
  );
  return server;
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

export async function startHttpMcpServer(options: { acceptToken?: () => string } = {}): Promise<TestHttpServer> {
  const handler = createMcpHandler(createMcp);
  const authorizations: Array<string | undefined> = [];
  const server: Server = createServer((req, res) => {
    void (async () => {
      authorizations.push(req.headers.authorization);
      if (options.acceptToken && req.headers.authorization !== `Bearer ${options.acceptToken()}`) {
        res.writeHead(401, { 'www-authenticate': 'Bearer' });
        res.end();
        return;
      }
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
        else if (Array.isArray(value)) headers.set(name, value.join(', '));
      }
      const response = await handler.fetch(new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method ?? 'GET',
        headers,
        ...(body ? { body } : {}),
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) {
        for await (const chunk of response.body) res.write(chunk);
      }
      res.end();
    })().catch((err: unknown) => {
      res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    authorizations,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
