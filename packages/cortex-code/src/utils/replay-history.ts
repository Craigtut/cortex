import { buildToolDisplayArgs } from '../tui/tool-display-args.js';

/**
 * Subset of the transcript API that message replay needs. Kept narrow so the
 * replay logic can be unit-tested against a simple fake.
 */
export interface ReplayTranscript {
  addUserMessage(text: string): void;
  startAssistantMessage(): void;
  appendAssistantChunk(chunk: string): void;
  finalizeAssistantMessage(finalText?: string): void;
  startToolCall(toolCallId: string, toolName: string, args: Record<string, unknown>): void;
  completeToolCall(toolCallId: string, result: unknown, details: unknown, durationMs: number): void;
  failToolCall(toolCallId: string, error: string, durationMs: number): void;
}

interface ContentBlock {
  type: string;
  [key: string]: unknown;
}

interface HistoryMessage {
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  isError?: boolean;
  role: string;
  content: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function isBlock(v: unknown): v is ContentBlock {
  return isRecord(v) && typeof v['type'] === 'string';
}

function asMessage(v: unknown): HistoryMessage | null {
  if (!isRecord(v)) return null;
  if (typeof v['role'] !== 'string') return null;
  return v as unknown as HistoryMessage;
}

/**
 * Extract plain text from a tool_result `content` field. Tool results arrive
 * either as a string or an array of text blocks; we flatten either shape down
 * to a displayable string. Non-text blocks (images etc.) are ignored.
 */
function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (isBlock(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      parts.push(block['text']);
    }
  }
  return parts.join('\n');
}

/**
 * Replay a saved session's message history into the transcript UI. The
 * history itself is already restored into Cortex's context by
 * `restoreConversationHistory`; this is purely a visual rehydration so the
 * user sees what they resumed.
 *
 * Walks messages in order, preserving interleaved text and tool_use blocks.
 * Pairs `tool_result` blocks in user messages with their earlier `tool_use`
 * by id. Any tool_use that never received a result (session interrupted
 * mid-tool) is rendered as a failed/interrupted call at the end.
 *
 * This function only calls transcript methods, which are pure UI mutations
 * with no network or persistence side effects. Safe to call at any time.
 */
export function replayHistoryToTranscript(
  history: unknown[],
  transcript: ReplayTranscript,
  utterances: ReadonlySet<string> = new Set(),
  loggedSpawns: ReadonlyMap<string, string> = new Map(),
): void {
  const backgroundSpawns = new Map<string, string>();
  const pendingToolCalls = new Set<string>();

  for (const raw of history) {
    const msg = asMessage(raw);
    if (!msg) continue;

    if (msg.role === 'user') {
      const text = extractToolResultText(msg.content);
      if (!utterances.has(text) && replayBackgroundResults(text, backgroundSpawns, loggedSpawns, transcript)) continue;
      replayUserMessage(msg.content, transcript, pendingToolCalls);
    } else if (msg.role === 'assistant') {
      replayAssistantMessage(msg.content, transcript, pendingToolCalls);
    } else if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string') {
      const id = msg.toolCallId;
      const output = extractToolResultText(msg.content);
      if (msg.toolName === 'SubAgent') {
        const task = /^Sub-agent spawned in background\. Task ID: (\S+)/.exec(output);
        if (task?.[1]) {
          backgroundSpawns.set(task[1], id);
          pendingToolCalls.delete(id);
          continue;
        }
      }
      if (msg.isError) transcript.failToolCall(id, output || 'Tool error.', 0);
      else transcript.completeToolCall(id, output, msg.details, 0);
      pendingToolCalls.delete(id);
    }
  }

  // Tool calls with no matching result: session ended mid-tool. Render as
  // interrupted so the UI doesn't show them as still-running spinners.
  for (const id of backgroundSpawns.values()) {
    transcript.failToolCall(id, 'Interrupted before the sub-agent completed.', 0);
  }
  for (const toolCallId of pendingToolCalls) {
    transcript.failToolCall(toolCallId, 'Interrupted before the tool completed.', 0);
  }
}

function replayUserMessage(
  content: unknown,
  transcript: ReplayTranscript,
  pendingToolCalls: Set<string>,
): void {
  if (typeof content === 'string') {
    if (content.trim()) transcript.addUserMessage(content);
    return;
  }
  if (!Array.isArray(content)) return;

  for (const block of content) {
    if (!isBlock(block)) continue;

    if (block['type'] === 'text') {
      const text = typeof block['text'] === 'string' ? block['text'] : '';
      if (text.trim()) transcript.addUserMessage(text);
    } else if (block['type'] === 'tool_result') {
      const toolUseId = typeof block['tool_use_id'] === 'string' ? block['tool_use_id'] : '';
      if (!toolUseId) continue;
      const text = extractToolResultText(block['content']);
      const isError = block['is_error'] === true;
      if (isError) {
        transcript.failToolCall(toolUseId, text || 'Tool error.', 0);
      } else {
        transcript.completeToolCall(toolUseId, { summary: text }, undefined, 0);
      }
      pendingToolCalls.delete(toolUseId);
    }
  }
}

function replayAssistantMessage(
  content: unknown,
  transcript: ReplayTranscript,
  pendingToolCalls: Set<string>,
): void {
  if (typeof content === 'string') {
    if (!content.trim()) return;
    transcript.startAssistantMessage();
    transcript.finalizeAssistantMessage(content);
    return;
  }
  if (!Array.isArray(content)) return;

  let assistantOpen = false;
  let assistantText = '';

  const flushAssistant = (): void => {
    if (!assistantOpen) return;
    transcript.finalizeAssistantMessage(assistantText);
    assistantOpen = false;
    assistantText = '';
  };

  for (const block of content) {
    if (!isBlock(block)) continue;

    if (block['type'] === 'text') {
      const text = typeof block['text'] === 'string' ? block['text'] : '';
      if (!text) continue;
      if (!assistantOpen) {
        transcript.startAssistantMessage();
        assistantOpen = true;
      }
      transcript.appendAssistantChunk(text);
      assistantText += text;
    } else if (block['type'] === 'tool_use' || block['type'] === 'toolCall') {
      flushAssistant();
      const id = typeof block['id'] === 'string' ? block['id'] : '';
      const name = typeof block['name'] === 'string' ? block['name'] : 'unknown';
      const input = block['type'] === 'toolCall' ? block['arguments'] : block['input'];
      if (!id) continue;
      transcript.startToolCall(id, name, buildToolDisplayArgs(name, isRecord(input) ? input : {}));
      pendingToolCalls.add(id);
    }
  }

  flushAssistant();
}

/** Older model histories lack provenance. Require a matching recorded spawn as well as the delivery envelope. */
function replayBackgroundResults(
  text: string, spawns: Map<string, string>, loggedSpawns: ReadonlyMap<string, string>, transcript: ReplayTranscript,
): boolean {
  const envelopes = [...text.matchAll(/(?:^|\n\n---\n\n)\[Background sub-agent ([^\s\]]+) (completed|failed|timed out; partial output below)\] \(\d+ turns, \$[\d.]+, [\d.]+s\)\n\n/g)];
  if (envelopes[0]?.index !== 0 || !envelopes.every(match => spawns.has(match[1]!) || loggedSpawns.has(match[1]!))) return false;
  for (const [index, match] of envelopes.entries()) {
    const task = match[1]!;
    const id = spawns.get(task) ?? task;
    if (!spawns.has(task)) transcript.startToolCall(id, 'SubAgent', { instructions: loggedSpawns.get(task), background: true });
    spawns.delete(task);
    const output = text.slice(match.index + match[0].length, envelopes[index + 1]?.index);
    if (match[2] === 'completed') transcript.completeToolCall(id, output, { status: 'completed' }, 0);
    else transcript.failToolCall(id, output || match[2]!, 0);
  }
  return true;
}
