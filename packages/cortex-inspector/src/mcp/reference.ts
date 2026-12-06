/**
 * The text "Copy for agent" puts on the clipboard: what the entity is, and
 * the exact MCP tool call that looks it up. Owned here, beside the tools, so
 * the names and arguments cannot drift from what the server registers
 * (tests/mcp.test.ts calls every one).
 */

import type { EntityRef } from '../api/types.js';

export function agentLookup(sessionId: string, ref: EntityRef): { tool: string; args: Record<string, unknown> } {
  switch (ref.type) {
    case 'call':
      return { tool: 'get_call', args: { sessionId, callId: ref.id } };
    case 'tool':
      return { tool: 'get_tool', args: { sessionId, toolCallId: ref.id } };
    case 'memory':
      return { tool: 'get_memory_event', args: { sessionId, id: ref.id } };
    case 'loop':
      return { tool: 'get_memory', args: { sessionId, loopPath: ref.id } };
    case 'exchange':
      return { tool: 'get_exchange', args: { sessionId, exchangeId: ref.id } };
    case 'log':
      return { tool: 'get_logs', args: { sessionId } };
  }
}

export function agentReference(sessionId: string, ref: EntityRef): string {
  const { tool, args } = agentLookup(sessionId, ref);
  const what = ref.type === 'log' ? `log line ${ref.id}` : `${ref.type} ${ref.id}`;
  return `Cortex Inspector: ${what} in session ${sessionId}. Look it up with the cortex-inspector MCP server: ${tool} ${JSON.stringify(args)}`;
}
