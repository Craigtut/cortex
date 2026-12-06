/**
 * The composition manifest of one agentic request: which part of the context
 * every message came from (system head, each slot, observations, history,
 * injections, the current tick), the cache breakpoint regions, and token
 * estimates per part. Built by the context pipeline only while the inspector
 * is active, and recorded with the request it describes.
 *
 * Ranges index the messages the provider request carries: the pipeline's
 * output after pi's `convertToLlm`, which drops messages whose role is not
 * an LLM role. Building the ranges against that same filter keeps them
 * aligned with the recorded `llm.request` messages.
 */

import type { CompactionPassReport } from '../compaction/index.js';
import type { AgentMessage } from '../context-manager.js';
import { messageTokens } from '../compaction/message-tokens.js';
import type { ManifestSegment, RecordDataMap, SegmentKind } from '../inspector/protocol/records.js';

/** The roles pi's default convertToLlm keeps. */
const LLM_ROLES = new Set(['system', 'user', 'assistant', 'toolResult']);

export type ManifestDraft = Omit<RecordDataMap['context.manifest'], 'callId'>;

/** Where the pipeline inserted its view injections, and what they were. */
export interface InjectionLayout {
  /** The injected message objects, in insertion order. */
  messages: readonly AgentMessage[];
  /** Labels for the stable injections ('ephemeral', 'skills'), in order. */
  stableLabels: readonly string[];
  /** Labels for the volatile injections ('background_tasks'), in order. */
  volatileLabels: readonly string[];
  headline: boolean;
}

export interface ManifestInput {
  messages: readonly AgentMessage[];
  historyStart: number;
  slotNames: readonly string[];
  injections: InjectionLayout | null;
  breakpoints: { slotEnd: number; boundary: number; api?: { bp2: number; bp3: number } };
  preTransformCount: number;
  /** What compaction shortened or hid in this request's view. */
  compaction: CompactionPassReport | null;
}

interface RawSegment {
  kind: SegmentKind;
  name?: string;
  start: number;
  end: number;
}

/** What {@link composeSegments} needs: a request and where its parts begin. */
export interface CompositionInput {
  messages: readonly AgentMessage[];
  historyStart: number;
  slotNames: readonly string[];
  injections: InjectionLayout | null;
  /** Where the current tick begins (history ends here when nothing is injected). */
  boundary: number;
}

/** A request's parts, with provider-request ranges and estimated tokens. */
export interface Composition {
  segments: ManifestSegment[];
  /** Cortex index to provider-request index, for every position up to and including the end. */
  llmIndexBefore: readonly number[];
  /** Messages the provider request carries. */
  messageCount: number;
}

/**
 * Split a request into its parts (system head, slots, observations, history,
 * injections, the current tick) and estimate each. The one place a request's
 * size is computed by part: the context account sizes sent and next requests
 * with it, and the manifest records it.
 */
export function composeSegments(input: CompositionInput): Composition {
  const { messages, historyStart } = input;
  const raw: RawSegment[] = [];
  const end = messages.length;

  if (end > 0) raw.push({ kind: 'system', start: 0, end: 1 });
  for (let i = 1; i < Math.min(historyStart, end); i++) {
    const name = input.slotNames[i - 1];
    raw.push(name === '_observations'
      ? { kind: 'observations', name, start: i, end: i + 1 }
      : { kind: 'slot', ...(name ? { name } : {}), start: i, end: i + 1 });
  }

  const injectionStart = findInjectionStart(messages, input.injections);
  const injectionCount = injectionStart === -1 ? 0 : input.injections!.messages.length;
  const historyEnd = injectionStart === -1 ? input.boundary : injectionStart;
  const boundedHistoryEnd = Math.min(Math.max(historyEnd, historyStart), end);
  if (boundedHistoryEnd > historyStart) raw.push({ kind: 'history', start: historyStart, end: boundedHistoryEnd });

  let cursor = boundedHistoryEnd;
  if (injectionStart !== -1) {
    const layout = input.injections!;
    const labels: Array<{ kind: SegmentKind; name: string }> = [
      ...layout.stableLabels.map((name) => ({ kind: 'stable_injection' as const, name })),
      ...layout.volatileLabels.map((name) => ({ kind: 'volatile_injection' as const, name })),
      ...(layout.headline ? [{ kind: 'headline' as const, name: 'headline' }] : []),
    ];
    for (let k = 0; k < injectionCount && cursor < end; k++, cursor++) {
      const label = labels[k] ?? { kind: 'stable_injection' as const, name: 'injection' };
      raw.push({ kind: label.kind, name: label.name, start: cursor, end: cursor + 1 });
    }
  }
  if (cursor < end) raw.push({ kind: 'tick', start: cursor, end });

  // Map Cortex indices to provider-request indices.
  const llmIndexBefore: number[] = new Array(end + 1);
  let kept = 0;
  for (let i = 0; i < end; i++) {
    llmIndexBefore[i] = kept;
    if (LLM_ROLES.has(messages[i]!.role)) kept++;
  }
  llmIndexBefore[end] = kept;

  const segments: ManifestSegment[] = [];
  for (const seg of raw) {
    let tokens = 0;
    for (let i = seg.start; i < seg.end; i++) {
      const message = messages[i]!;
      if (LLM_ROLES.has(message.role)) tokens += messageTokens(message);
    }
    segments.push({
      kind: seg.kind,
      ...(seg.name ? { name: seg.name } : {}),
      range: [llmIndexBefore[seg.start]!, llmIndexBefore[seg.end]!],
      estTokens: tokens,
    });
  }
  return { segments, llmIndexBefore, messageCount: kept };
}

/** Total estimated tokens of a composition. */
export function compositionTokens(composition: Composition): number {
  return composition.segments.reduce((sum, s) => sum + s.estTokens, 0);
}

export function buildManifest(input: ManifestInput, composition?: Composition): ManifestDraft {
  const { messages } = input;
  const end = messages.length;
  const { segments, llmIndexBefore, messageCount } = composition ?? composeSegments({
    messages,
    historyStart: input.historyStart,
    slotNames: input.slotNames,
    injections: input.injections,
    boundary: input.breakpoints.boundary,
  });
  const at = (index: number): number => llmIndexBefore[Math.min(Math.max(index, 0), end)]!;
  return {
    segments,
    breakpoints: {
      slotEnd: at(input.breakpoints.slotEnd),
      boundary: at(input.breakpoints.boundary),
      ...(input.breakpoints.api ? { api: input.breakpoints.api } : {}),
    },
    removed: removedFrom(messages, input.compaction, llmIndexBefore),
    messageCount,
    preTransformCount: input.preTransformCount,
  };
}

function findInjectionStart(messages: readonly AgentMessage[], layout: InjectionLayout | null): number {
  const first = layout?.messages[0];
  if (!first) return -1;
  return messages.indexOf(first);
}

/** Place the pass report's messages in the request, by identity. */
function removedFrom(
  messages: readonly AgentMessage[],
  report: CompactionPassReport | null,
  llmIndexBefore: readonly number[],
): ManifestDraft['removed'] {
  const removed: ManifestDraft['removed'] = { microcompacted: [] };
  if (!report) return removed;
  for (const { message, action, savedTokens } of report.trimmed) {
    const index = messages.indexOf(message);
    if (index !== -1) removed.microcompacted.push({ index: llmIndexBefore[index]!, action, savedTokens });
  }
  if (report.hidden) {
    const noteIndex = messages.indexOf(report.hidden.note);
    if (noteIndex !== -1) removed.failsafe = { noteIndex: llmIndexBefore[noteIndex]!, hiddenCount: report.hidden.count };
  }
  return removed;
}
