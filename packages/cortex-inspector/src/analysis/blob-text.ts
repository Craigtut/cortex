/**
 * Recorded content as readable text: a pi message (text, thinking, tool
 * calls, tool results), a text blob, or JSON. Used by search snippets and
 * the MCP tools.
 */

interface ContentPart {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  mimeType?: string;
}

interface PiMessage {
  role?: string;
  content?: string | ContentPart[];
  toolName?: string;
  isError?: boolean;
  toolsAdded?: Array<{ name?: string }>;
}

/** A recorded pi message (or any text blob) as readable text. */
export function renderBlob(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const v = value as PiMessage & { text?: unknown };
  if (typeof v.text === 'string' && v.content === undefined) return v.text;
  if (v.content === undefined) return JSON.stringify(value, null, 2);
  const lines: string[] = [];
  if (v.role === 'toolResult') lines.push(`[result of ${v.toolName ?? 'tool'}${v.isError ? ', error' : ''}]`);
  const parts: ContentPart[] = typeof v.content === 'string' ? [{ type: 'text', text: v.content }] : v.content;
  for (const part of parts) {
    if (part.type === 'thinking') lines.push(`[thinking]\n${part.thinking ?? ''}`);
    else if (part.type === 'toolCall') lines.push(`[calls ${part.name} (${part.id})] ${JSON.stringify(part.arguments)}`);
    else if (part.type === 'image') lines.push(`[image ${part.mimeType ?? ''}]`);
    else lines.push(part.text ?? JSON.stringify(part));
  }
  if (v.toolsAdded?.length) lines.push(`[declares ${v.toolsAdded.length} tools: ${v.toolsAdded.map((t) => t.name).join(', ')}]`);
  return lines.join('\n');
}
