/**
 * The command palette's catalog and ranking: views, actions, loops and
 * entities by id or name, matched fuzzily. Full-text hits from the hub's
 * search come in separately and map to the entity that holds them.
 */
import type { CallListItem, EntityRef, Exchange, LoopSummary, SearchHit, ToolCallItem } from '../../../src/api/types';

export const PALETTE_VIEWS = ['story', 'timeline', 'context', 'memory', 'cache', 'gates'] as const;
export type PaletteView = (typeof PALETTE_VIEWS)[number];
export type PaletteAction = 'console' | 'follow' | 'sessions' | 'copy-link';

export type PaletteTarget =
  | { kind: 'view'; view: PaletteView }
  | { kind: 'select'; ref: EntityRef }
  | { kind: 'action'; action: PaletteAction }
  /** A console line: open the console filtered to the query. */
  | { kind: 'log'; text: string };

export interface PaletteItem {
  key: string;
  section: 'go to' | 'actions' | 'loops' | 'exchanges' | 'calls' | 'tools' | 'text';
  title: string;
  detail: string;
  /** Extra text matched but not shown. */
  keywords?: string;
  target: PaletteTarget;
}

const ACTIONS: Array<{ action: PaletteAction; title: string; detail: string }> = [
  { action: 'console', title: 'toggle console', detail: "the app's log lines" },
  { action: 'follow', title: 'toggle follow', detail: 'keep the newest exchange in view' },
  { action: 'copy-link', title: 'copy link', detail: 'a deep link to this view and selection' },
  { action: 'sessions', title: 'all sessions', detail: 'back to the session list' },
];

const VIEW_DETAIL: Record<PaletteView, string> = {
  story: 'exchanges, each message and everything done to answer it',
  timeline: 'loops, calls, tools and memory on one time axis',
  context: 'how each request was composed, part by part',
  memory: 'observer and reflector runs, swaps, observations',
  cache: 'where the prompt cache broke and what it cost',
  gates: 'permission, safety and sandbox decisions',
};

export function catalog(input: {
  loops: readonly LoopSummary[];
  exchanges: readonly Exchange[];
  calls: readonly CallListItem[];
  tools: readonly ToolCallItem[];
}): PaletteItem[] {
  const items: PaletteItem[] = [];
  for (const view of PALETTE_VIEWS) items.push({ key: `view:${view}`, section: 'go to', title: view, detail: VIEW_DETAIL[view], target: { kind: 'view', view } });
  for (const a of ACTIONS) items.push({ key: `action:${a.action}`, section: 'actions', title: a.title, detail: a.detail, target: { kind: 'action', action: a.action } });
  for (const l of input.loops) {
    items.push({ key: `loop:${l.loopPath}`, section: 'loops', title: l.label.toLowerCase(), detail: `${l.role} · ${l.modelId ?? 'model'}`, keywords: l.loopPath, target: { kind: 'select', ref: { type: 'loop', id: l.loopPath } } });
  }
  for (const x of input.exchanges) {
    items.push({ key: `exchange:${x.id}`, section: 'exchanges', title: x.id, detail: oneLine(x.userText ?? 'no user message'), keywords: x.userText ?? '', target: { kind: 'select', ref: { type: 'exchange', id: x.id } } });
  }
  for (const c of input.calls) {
    items.push({ key: `call:${c.callId}`, section: 'calls', title: c.callId, detail: `${c.purpose} · ${c.loopPath ?? 'main'} · ${oneLine(c.sentence)}`, keywords: `${c.purpose} ${c.modelId}`, target: { kind: 'select', ref: { type: 'call', id: c.callId } } });
  }
  for (const t of input.tools) {
    items.push({ key: `tool:${t.toolCallId}`, section: 'tools', title: t.toolName, detail: `${t.toolCallId}${t.isError ? ' · error' : ''}`, keywords: t.toolCallId, target: { kind: 'select', ref: { type: 'tool', id: t.toolCallId } } });
  }
  return items;
}

/**
 * Score `text` against `query`: null when the query's characters don't all
 * appear in order. Exact beats prefix beats substring beats a scattered
 * subsequence; earlier and tighter matches win within each.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 0;
  if (t === q) return 1000;
  const at = t.indexOf(q);
  if (at === 0) return 800 - t.length * 0.01;
  if (at > 0) return 600 - at - (/[\s:/·_-]/.test(t[at - 1]!) ? 0 : 50);
  let ti = 0;
  let gaps = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return null;
    gaps += found - ti;
    ti = found + 1;
  }
  return 200 - gaps;
}

/** A title match at least this good (exact or prefix) outranks full-text hits. */
export const STRONG_MATCH = 800;

export interface Ranked {
  /** Exact and prefix title matches: what the user most likely typed. */
  strong: PaletteItem[];
  /** Substring, scattered and detail matches. */
  weak: PaletteItem[];
}

/**
 * Rank the catalog for a query, grouped by section (sections ordered by
 * their best match) and capped per section so one long list, usually calls,
 * can't bury the rest. With no query: views and actions only.
 */
export function rank(items: readonly PaletteItem[], query: string, perSection = 6): Ranked {
  const q = query.trim();
  if (!q) return { strong: items.filter((i) => i.section === 'go to' || i.section === 'actions'), weak: [] };
  const needle = q.toLowerCase();
  const bySection = new Map<string, Array<{ item: PaletteItem; score: number }>>();
  for (const item of items) {
    const title = fuzzyScore(q, item.title);
    // Detail and keywords count only as substrings, so scattered letters don't drag in every call.
    const rest = [item.detail, item.keywords ?? ''].some((s) => s.toLowerCase().includes(needle)) ? 300 : null;
    const score = Math.max(title ?? -1, rest ?? -1);
    if (score < 0) continue;
    const list = bySection.get(item.section) ?? [];
    list.push({ item, score });
    bySection.set(item.section, list);
  }
  const groups = [...bySection.values()].map((list) => list.sort((a, b) => b.score - a.score).slice(0, perSection));
  groups.sort((a, b) => b[0]!.score - a[0]!.score);
  const strong: PaletteItem[] = [];
  const weak: PaletteItem[] = [];
  for (const group of groups) for (const { item, score } of group) (score >= STRONG_MATCH ? strong : weak).push(item);
  return { strong, weak };
}

/** Finds the exchange a duplex log entry belongs to (seqs count per agent). */
export type ExchangeOfEntry = (agentId: string | null, seq: number) => string | null;

/** Where a full-text hit opens: the entity that holds the text. */
export function hitTarget(hit: SearchHit, query: string, exchangeOf: ExchangeOfEntry = () => null): PaletteTarget | null {
  switch (hit.kind) {
    case 'message':
    case 'response':
      return hit.callId ? { kind: 'select', ref: { type: 'call', id: hit.callId } } : null;
    case 'tool_args':
    case 'tool_result':
      return hit.toolCallId ? { kind: 'select', ref: { type: 'tool', id: hit.toolCallId } } : null;
    case 'observations':
      return hit.memoryEventId ? { kind: 'select', ref: { type: 'memory', id: hit.memoryEventId } } : null;
    case 'log': {
      const exchange = hit.logSeq !== null ? exchangeOf(hit.agentId, hit.logSeq) : null;
      return exchange ? { kind: 'select', ref: { type: 'exchange', id: exchange } } : null;
    }
    case 'console':
      return { kind: 'log', text: query };
  }
}

export function hitItem(hit: SearchHit, query: string, n: number, exchangeOf?: ExchangeOfEntry): PaletteItem | null {
  const target = hitTarget(hit, query, exchangeOf);
  if (!target) return null;
  const where =
    hit.kind === 'message' ? `message ${hit.index ?? '?'} of ${hit.callId}`
    : hit.kind === 'response' ? `response of ${hit.callId}`
    : hit.kind === 'tool_args' ? `arguments of ${hit.toolCallId}`
    : hit.kind === 'tool_result' ? `result of ${hit.toolCallId}`
    : hit.kind === 'observations' ? `observations · ${hit.memoryEventId}`
    : hit.kind === 'log' ? `duplex log #${hit.logSeq ?? '?'}${target.kind === 'select' ? ` · ${target.ref.id}` : ''}`
    : 'console';
  return { key: `hit:${n}:${hit.ref}:${hit.index ?? ''}:${hit.logSeq ?? ''}`, section: 'text', title: oneLine(hit.snippet), detail: `${where}${hit.loopPath ? ` · ${hit.loopPath}` : ''}`, target };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 140);
}
