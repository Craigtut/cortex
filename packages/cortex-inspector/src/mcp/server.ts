/**
 * `cortex-inspector mcp`: the inspector as a stdio MCP server, started by a
 * coding agent (docs/inspector/agents.md). Stdout carries the protocol only;
 * diagnostics go to stderr.
 */

import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { INSPECTOR_DEFAULT_PORT, inspectorPaths, readInspectorConfig } from '@animus-labs/cortex/inspector';
import { ResolvingSource } from './source.js';
import { registerInspectorTools } from './tools.js';

export const MCP_INSTRUCTIONS = `Cortex Inspector: recorded internals of Cortex agent processes (every LLM call's exact context, prompt-cache verdicts and their causes, observational memory, tool calls with safety and permission decisions, talker and reasoner handoffs).

Start with get_selection when the person refers to something they are looking at, or pastes a reference copied from the inspector UI ("Cortex Inspector: call c44 in session ..."). Then drill in: get_call for one call's cache analysis and prompt map, diff_calls to explain what changed and why a cache broke, get_message and get_tool for content. Call ids (c44) are per session; tool call ids and memory event ids come from other results. Sizes are calibrated token estimates unless a field says chars.`;

export function createInspectorMcpServer(source: ResolvingSource, version: string): McpServer {
  const server = new McpServer({ name: 'cortex-inspector', version }, { instructions: MCP_INSTRUCTIONS });
  registerInspectorTools(server, () => source.get());
  return server;
}

export async function runMcpServer(options: { home?: string; port?: number; version: string }): Promise<void> {
  const paths = inspectorPaths(options.home);
  const port = () => options.port ?? readInspectorConfig(paths).port ?? INSPECTOR_DEFAULT_PORT;
  const source = new ResolvingSource(paths, port);
  const server = createInspectorMcpServer(source, options.version);
  const transport = new StdioServerTransport();
  const shutdown = () => {
    source.close();
    void server.close().finally(() => process.exit(0));
  };
  process.stdin.on('end', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  await server.connect(transport);
}
