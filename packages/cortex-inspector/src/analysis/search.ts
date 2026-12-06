/**
 * Full-text search over a session's recorded content: request messages,
 * responses, tool arguments and results, session log text, the app's console
 * lines, and observations.
 * Each blob is searched once (blobs are shared), through the store's SQL,
 * so content never has to be loaded to rule it out.
 */

import type { SearchHit } from '../api/types.js';
import type { SessionModel } from '../model/session-model.js';
import { renderBlob } from './blob-text.js';

export interface SearchableStore {
  /** Which of `hashes` contain `needle`, case-insensitively. */
  blobsContaining(hashes: readonly string[], needle: string): Set<string>;
  blob(hash: string): string | undefined;
}

type Site = Omit<SearchHit, 'snippet' | 'ref'>;

export function searchSession(model: SessionModel, store: SearchableStore, query: string, limit = 50): SearchHit[] {
  const needle = query.trim();
  if (!needle) return [];
  const sites = new Map<string, Site[]>();
  const at = (ref: string | null | undefined, site: Site) => {
    if (!ref) return;
    const list = sites.get(ref) ?? [];
    list.push(site);
    sites.set(ref, list);
  };
  const none = { callId: null, index: null, toolCallId: null, logSeq: null, memoryEventId: null, agentId: null };

  for (const callId of model.callOrder) {
    const call = model.calls.get(callId)!;
    call.messageRefs.forEach((ref, index) => at(ref, { ...none, kind: 'message', callId, index, loopPath: call.loopPath, ts: call.startedAt }));
    at(call.responseRef, { ...none, kind: 'response', callId, loopPath: call.loopPath, ts: call.endedAt ?? call.startedAt });
  }
  for (const tool of model.tools.values()) {
    at(tool.argsRef, { ...none, kind: 'tool_args', toolCallId: tool.toolCallId, callId: tool.callId, loopPath: tool.loopPath, ts: tool.startedAt });
    at(tool.resultRef, { ...none, kind: 'tool_result', toolCallId: tool.toolCallId, callId: tool.callId, loopPath: tool.loopPath, ts: tool.endedAt ?? tool.startedAt });
  }
  for (const run of model.memoryRuns.values()) {
    at(run.outputRef, { ...none, kind: 'observations', memoryEventId: run.id, loopPath: run.loopPath, ts: run.startedAt });
  }

  const hits: SearchHit[] = [];
  const lower = needle.toLowerCase();
  // Inline log text is searched in memory; long entries are blobs.
  for (const entry of model.log) {
    if (entry.content?.toLowerCase().includes(lower)) {
      hits.push({ ...none, kind: 'log', logSeq: entry.seq, agentId: entry.agentId, loopPath: entry.loopPath, ts: entry.timestamp, ref: '', snippet: snippet(entry.content, lower) });
    } else {
      at(entry.contentRef, { ...none, kind: 'log', logSeq: entry.seq, agentId: entry.agentId, loopPath: entry.loopPath, ts: entry.timestamp });
    }
  }

  for (const line of model.logs) {
    if (line.message.toLowerCase().includes(lower)) {
      hits.push({ ...none, kind: 'console', logSeq: line.seq, loopPath: line.loopPath, ts: line.ts, ref: '', snippet: snippet(line.message, lower) });
    }
  }

  const matched = store.blobsContaining([...sites.keys()], needle);
  for (const ref of matched) {
    const json = store.blob(ref);
    if (json === undefined) continue;
    const text = renderBlob(JSON.parse(json) as unknown);
    // A match inside JSON syntax only (a key name, an escape) has no readable snippet; skip it.
    if (!text.toLowerCase().includes(lower)) continue;
    const snip = snippet(text, lower);
    for (const site of sites.get(ref)!) hits.push({ ...site, ref, snippet: snip });
  }
  return hits.sort((a, b) => a.ts - b.ts).slice(0, limit);
}

function snippet(text: string, lower: string, radius = 90): string {
  const i = text.toLowerCase().indexOf(lower);
  const start = Math.max(0, i - radius);
  const end = Math.min(text.length, i + lower.length + radius);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`;
}
