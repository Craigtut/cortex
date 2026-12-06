/**
 * The Gates view (docs/inspector/product-design.md, "Gates"): every tool call
 * through permissions, Bash safety and the sandbox. The funnel counts tool
 * calls, not decisions, so a call checked twice counts once per stage.
 */

import type { GatesReport } from '../api/types.js';
import type { SessionModel } from '../model/session-model.js';
import { renderBlob } from './blob-text.js';

const ARGS_PREVIEW = 160;

export function gatesReport(model: SessionModel): GatesReport {
  const denied = new Set<string>();
  const blocked = new Set<string>();
  const sandboxed = new Set<string>();
  for (const d of model.decisions) {
    if (!d.toolCallId) continue;
    if (d.kind === 'permission' && d.decision === 'deny') denied.add(d.toolCallId);
    if (d.kind === 'safety' && d.decision === 'block') blocked.add(d.toolCallId);
    if (d.kind === 'sandbox') sandboxed.add(d.toolCallId);
  }
  let executed = 0;
  let unfinished = 0;
  for (const tool of model.tools.values()) {
    if (denied.has(tool.toolCallId) || blocked.has(tool.toolCallId)) continue;
    if (tool.endedAt === null) unfinished++;
    else executed++;
  }
  const rulings = new Map(model.decisions.filter((d) => d.askId && d.kind === 'permission').map((d) => [d.askId!, d.decision as 'allow' | 'deny']));
  return {
    funnel: { requested: model.tools.size, permissionDenied: denied.size, safetyBlocked: blocked.size, executed, unfinished, sandboxDenied: sandboxed.size },
    decisions: model.decisions.map((d) => ({ ...d, args: d.command ?? argsPreview(model, d.toolCallId) })),
    asks: [...model.asks.values()].sort((a, b) => a.openedAt - b.openedAt).map((a) => ({ ...a, decision: rulings.get(a.askId) ?? null })),
  };
}

/** The argument that says what a call does, when there is one: a command, a path, a pattern, a URL. */
const HEADLINE_KEYS = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description'];

function headlineArg(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of HEADLINE_KEYS) if (typeof record[key] === 'string') return record[key] as string;
  const entries = Object.entries(record).filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean');
  return entries.length ? entries.map(([k, v]) => `${k}: ${String(v)}`).join(' · ') : null;
}

function argsPreview(model: SessionModel, toolCallId: string | null): string | null {
  const ref = toolCallId ? model.tools.get(toolCallId)?.argsRef : null;
  const json = ref ? model.blobs.blob(ref) : undefined;
  if (json === undefined) return null;
  const value = JSON.parse(json) as unknown;
  const text = (headlineArg(value) ?? renderBlob(value)).replace(/\s+/g, ' ').trim();
  return text.length > ARGS_PREVIEW ? `${text.slice(0, ARGS_PREVIEW)}…` : text;
}
