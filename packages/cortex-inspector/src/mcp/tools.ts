/**
 * The inspector's MCP tools (docs/inspector/architecture.md, "MCP tools").
 * Every tool reads through an `InspectorSource`, so it answers the same from
 * the running hub or from the store. `sessionId` is optional wherever it
 * appears: it defaults to the session open in the UI, then the attached
 * session, then the newest session that made calls.
 */

import { refusalFix } from '../apps/refusals.js';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { CallDetail, SessionListItem } from '../api/types.js';
import { groupAlerts } from '../analysis/alert-groups.js';
import { diffMessages } from '../analysis/message-diff.js';
import { renderBlob } from '../analysis/blob-text.js';
import { causalTree } from '../analysis/duplex-log.js';
import { diffLines, foldDiff } from '../analysis/text-diff.js';
import type { InspectorSource } from './source.js';
import {
  DEFAULT_MAX_CHARS,
  cacheSummary,
  callRow,
  clip,
  exchangeRow,
  exchangeSteps,
  memoryEventRow,
  messageRows,
  partOf,
  promptMap,
  toolOutcome,
  toolRow,
} from './render.js';

type Result = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

class ToolError extends Error {}

const sessionId = z.string().optional().describe('Session id. Defaults to the session open in the inspector UI, else the attached session, else the newest session with calls.');
const maxChars = z.number().int().min(200).max(200_000).optional().describe(`Clip long text to this many characters (default ${DEFAULT_MAX_CHARS}).`);

export function registerInspectorTools(server: McpServer, source: () => Promise<InspectorSource>): void {
  const tool = <S extends z.ZodObject>(name: string, description: string, inputSchema: S, run: (args: z.infer<S>, src: InspectorSource) => Promise<unknown>) => {
    server.registerTool(name, { description, inputSchema }, (async (args: z.infer<S>): Promise<Result> => {
      try {
        const src = await source();
        const out = await run(args, src);
        return { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 1) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
      }
    }) as never);
  };

  const resolveSession = async (src: InspectorSource, id: string | undefined): Promise<string> => {
    if (id) return id;
    const selection = await src.selection();
    if (selection?.sessionId) return selection.sessionId;
    const sessions = await src.sessions();
    const newest = [...sessions].sort((a, b) => b.startedAt - a.startedAt);
    const pick = sessions.find((s) => s.state === 'attached') ?? sessions.find((s) => s.state === 'connected' && s.calls > 0) ?? newest.find((s) => s.calls > 0) ?? newest[0];
    if (!pick) throw new ToolError('The inspector has no sessions yet. Start a Cortex process with the hub running, then attach it in the UI.');
    return pick.id;
  };
  const need = <T>(value: T | null | undefined, what: string): T => {
    if (value === null || value === undefined) throw new ToolError(`${what} not found.`);
    return value;
  };

  tool(
    'get_selection',
    'What the person has open in the Cortex Inspector web UI right now: the session, view, loop filter and selected entity (a call, tool call, memory event, loop or exchange), with a short summary of that entity. Call this first when asked about "this call", "what I am looking at", or a reference copied from the UI.',
    z.object({}),
    async (_args, src) => {
      if (src.kind !== 'hub') return { selection: null, note: 'No inspector hub is running, so there is no UI selection. Answers come from the store on disk.' };
      const selection = await src.selection();
      if (!selection?.sessionId) return { selection, note: 'Nothing is open in the inspector UI.' };
      const entity = selection.entity;
      let summary: unknown = null;
      if (entity?.type === 'call') {
        const call = await src.call(selection.sessionId, entity.id);
        if (call) summary = { ...callRow(call), cache: cacheSummary(call) };
      } else if (entity?.type === 'tool') {
        const t = await src.tool(selection.sessionId, entity.id);
        if (t) summary = toolRow(t);
      } else if (entity?.type === 'memory') {
        const events = await src.memoryEvents(selection.sessionId);
        const e = events?.find((x) => x.id === entity.id);
        if (e) summary = memoryEventRow(e);
      } else if (entity?.type === 'exchange') {
        const ex = (await src.exchanges(selection.sessionId))?.find((x) => x.id === entity.id);
        if (ex) summary = exchangeRow(ex);
      }
      return { selection: { ...selection, updatedAt: new Date(selection.updatedAt).toISOString() }, summary };
    },
  );

  tool(
    'list_sessions',
    "Sessions the inspector knows: live (attached or connected) and recorded, newest first, with app name, state, call count and cost. Also lists apps the hub is turning away because their inspector protocol version doesn't match, and which side to update (an app missing from the list is often one of these).",
    z.object({ limit: z.number().int().min(1).max(200).optional() }),
    async ({ limit }, src) => {
      const sessions = [...(await src.sessions())].sort((a, b) => b.startedAt - a.startedAt).slice(0, limit ?? 20);
      const refused = await src.refused();
      return {
        source: src.kind,
        sessions: sessions.map(sessionRow),
        ...(refused.length ? { refusedApps: refused.map((r) => ({ ...r, firstAt: new Date(r.firstAt).toISOString(), lastAt: new Date(r.lastAt).toISOString(), fix: refusalFix(r) })) } : {}),
      };
    },
  );

  tool(
    'get_session',
    'One session: its loops (role, model, calls, latest context against the window, cache read share, memory state), totals, grouped alerts and stream gaps.',
    z.object({ sessionId }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const s = need(await src.summary(id), `Session ${id}`);
      return {
        session: sessionRow(s.session),
        loops: s.loops.map((l) => ({
          loop: l.loopPath,
          label: l.label,
          role: l.role,
          model: l.modelId,
          calls: l.calls,
          costUsd: l.costUsd,
          latestContextTokens: l.lastContextTokens,
          contextWindow: l.contextWindow,
          cacheReadShare: l.cacheReadShare,
          inFlight: l.inFlight || undefined,
          memory: l.memory
            ? { observationTokens: l.memory.observationTokens, generation: l.memory.generation, swaps: l.memory.swaps, reflections: l.memory.reflections, bufferedChunks: l.memory.bufferedChunks, running: l.memory.running }
            : null,
        })),
        totals: s.totals,
        alerts: groupAlerts(s.alerts).map((g) => ({ severity: g.severity, kind: g.latest.kind, message: g.latest.message, count: g.all.length, targets: g.all.map((a) => a.target).filter(Boolean).slice(0, 12) })),
        gaps: s.gaps.length ? s.gaps : undefined,
      };
    },
  );

  tool(
    'list_exchanges',
    'Exchanges in a session: each is one user message and everything the agent did to answer it (loops involved, tools used, cost, cache share), with clipped user and reply text.',
    z.object({ sessionId, limit: z.number().int().min(1).max(200).optional(), fromIndex: z.number().int().min(1).optional() }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const list = need(await src.exchanges(id), `Session ${id}`);
      const from = args.fromIndex ?? Math.max(1, list.length - (args.limit ?? 30) + 1);
      return { sessionId: id, total: list.length, exchanges: list.filter((e) => e.index >= from).slice(0, args.limit ?? 30).map((e) => exchangeRow(e)) };
    },
  );

  tool(
    'get_exchange',
    'One exchange in full: the user message, the reply, and its steps (runs with each model call, the tools each call asked for, memory events, talker and reasoner handoffs). Use the call and tool ids to drill in.',
    z.object({ sessionId, exchangeId: z.string().optional(), index: z.number().int().min(1).optional().describe('1-based exchange number, as shown in the UI'), maxChars }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const list = need(await src.exchanges(id), `Session ${id}`);
      const e = need(args.exchangeId ? list.find((x) => x.id === args.exchangeId) : args.index ? list.find((x) => x.index === args.index) : list[list.length - 1], 'Exchange');
      const max = args.maxChars ?? DEFAULT_MAX_CHARS;
      return { ...exchangeRow(e, max), steps: exchangeSteps(e) };
    },
  );

  tool(
    'list_calls',
    'LLM calls in a session, oldest first: purpose (turn, observer, reflector, ...), model, input tokens, cache read and write, cache verdict (hit, partial, miss, break, cold), and a one-line sentence.',
    z.object({
      sessionId,
      loopPath: z.string().optional().describe('Only this loop, e.g. "main", "talker", "reasoner"'),
      purpose: z.string().optional().describe('Only this purpose, e.g. "turn"'),
      verdict: z.enum(['hit', 'partial', 'miss', 'break', 'cold', 'none']).optional(),
      errorsOnly: z.boolean().optional(),
      limit: z.number().int().min(1).max(500).optional().describe('Default 50, newest calls kept'),
    }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      let calls = need(await src.calls(id, { ...(args.loopPath ? { loopPath: args.loopPath } : {}), ...(args.purpose ? { purpose: args.purpose } : {}) }), `Session ${id}`);
      if (args.verdict) calls = calls.filter((c) => c.verdict === args.verdict);
      if (args.errorsOnly) calls = calls.filter((c) => c.error);
      const limit = args.limit ?? 50;
      return { sessionId: id, total: calls.length, calls: calls.slice(-limit).map(callRow) };
    },
  );

  tool(
    'get_call',
    "One LLM call. Always returns the header, the cache analysis (verdict, cause of any break, what the previous call held at the first difference) and the prompt map (Cortex's zones in request order with token sizes and what changed). `include` adds: messages (every request message with its part and a preview), response (the model's reply as text), tools (tool calls it made), payload (the provider request as sent, clipped).",
    z.object({
      sessionId,
      callId: z.string().describe('Call id like "c44"'),
      include: z.array(z.enum(['messages', 'response', 'tools', 'payload'])).optional(),
      maxChars,
    }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const call = need(await src.call(id, args.callId), `Call ${args.callId} in session ${id}`);
      const include = new Set(args.include ?? []);
      const max = args.maxChars ?? DEFAULT_MAX_CHARS;
      const out: Record<string, unknown> = {
        ...callRow(call),
        stopReason: call.stopReason,
        contextWindow: call.contextWindow,
        memoryActivationTokens: call.activationTokens,
        previousCallId: call.previousCallId,
        nextCallId: call.nextCallId,
        removedThisRequest: call.removed,
        cache: cacheSummary(call),
        promptMap: promptMap(call),
        memorySincePreviousCall: call.memoryBefore.length ? call.memoryBefore.map(memoryEventRow) : undefined,
        httpAttempts: call.httpAttempts.length > 1 ? call.httpAttempts : undefined,
      };
      if (include.has('messages')) out['messages'] = messageRows(call);
      if (include.has('tools')) out['tools'] = call.tools.map(toolRow);
      if (include.has('response')) out['response'] = call.responseRef ? clip(renderBlob(await src.blob(call.responseRef)), max) : null;
      if (include.has('payload')) out['payload'] = call.payloadRef ? clip(JSON.stringify(await src.blob(call.payloadRef)), max) : null;
      return out;
    },
  );

  tool(
    'diff_calls',
    'What changed between two calls of the same cache stream (by default the call and the one before it): the cache verdict and cause, then edited messages with a line diff, plus added and removed messages, each labeled with its prompt part. This is how to explain a cache break.',
    z.object({
      sessionId,
      callId: z.string(),
      againstCallId: z.string().optional().describe('Defaults to the previous call of the same stream'),
      lineDiff: z.boolean().optional().describe('Include line diffs for edited messages (default true)'),
      maxChars,
    }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const call = need(await src.call(id, args.callId), `Call ${args.callId}`);
      const againstId = args.againstCallId ?? call.previousCallId;
      if (!againstId) return { callId: call.callId, cache: cacheSummary(call), note: 'First call of its stream; nothing to compare against.' };
      const prev = need(await src.call(id, againstId), `Call ${againstId}`);
      const diff = diffMessages(prev, call);
      const max = args.maxChars ?? DEFAULT_MAX_CHARS;
      const row = (c: CallDetail) => (m: CallDetail['messages'][number]) => ({ index: m.index, role: m.role, part: partOf(c, m.partIndex), tokens: m.tokens, preview: m.preview });
      const edits = await Promise.all(
        diff.edits.map(async (e) => {
          const base = { part: partOf(call, e.after.partIndex), role: e.after.role, message: e.moved ? `${e.before.index} -> ${e.after.index}` : e.after.index, tokens: `${e.before.tokens} -> ${e.after.tokens}` };
          if (args.lineDiff === false) return base;
          const before = renderBlob(await src.blob(e.before.ref));
          const after = renderBlob(await src.blob(e.after.ref));
          const text = foldDiff(diffLines(before, after))
            .map((l) => (l.op === 'fold' ? `  ··· ${l.count} unchanged lines` : `${l.op === 'add' ? '+' : l.op === 'del' ? '-' : ' '} ${l.text}`))
            .join('\n');
          return { ...base, diff: clip(text, max) };
        }),
      );
      return {
        callId: call.callId,
        against: prev.callId,
        cache: cacheSummary(call),
        removedThisRequest: call.removed,
        edited: edits,
        added: diff.added.map(row(call)),
        removed: diff.removed.map(row(prev)),
      };
    },
  );

  tool(
    'get_message',
    'The full content of one message in a call\'s request, by its index (from get_call include messages or the prompt map ranges), rendered as text: text, thinking, tool calls with arguments, tool results.',
    z.object({ sessionId, callId: z.string(), index: z.number().int().min(0), maxChars }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const call = need(await src.call(id, args.callId), `Call ${args.callId}`);
      const m = need(call.messages.find((x) => x.index === args.index), `Message ${args.index} in ${args.callId}`);
      return { callId: call.callId, index: m.index, role: m.role, part: partOf(call, m.partIndex), tokens: m.tokens, content: clip(renderBlob(await src.blob(m.ref)), args.maxChars ?? DEFAULT_MAX_CHARS) };
    },
  );

  tool(
    'get_tool',
    'One tool call: arguments, result, outcome (ok, error, blocked by safety, denied by permission), the permission and safety decisions, persisted-result sizes, the LLM call that requested it, and any model calls the tool made itself (Bash safety classifier, WebFetch summary).',
    z.object({ sessionId, toolCallId: z.string(), maxChars }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const t = need(await src.tool(id, args.toolCallId), `Tool call ${args.toolCallId}`);
      const max = args.maxChars ?? DEFAULT_MAX_CHARS;
      return {
        ...toolRow(t),
        outcome: toolOutcome(t),
        loop: t.loopPath,
        startedAt: new Date(t.startedAt).toISOString(),
        permission: t.permission,
        safety: t.safety,
        persisted: t.persisted ? { ...t.persisted, unit: 'chars' } : null,
        ...(t.sideCalls.length ? { modelCallsItMade: t.sideCalls } : {}),
        arguments: t.argsRef ? clip(JSON.stringify(await src.blob(t.argsRef), null, 1), max) : null,
        result: t.resultRef ? clip(renderBlob(await src.blob(t.resultRef)), max) : null,
      };
    },
  );

  tool(
    'get_memory',
    "A loop's observational memory: active observation tokens, generation, buffered chunks waiting for activation, thresholds, and per turn call how the context split into system head, observations, history and the current turn.",
    z.object({ sessionId, loopPath: z.string().optional().describe('Defaults to the first loop with memory') }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      let loop = args.loopPath;
      if (!loop) {
        const s = need(await src.summary(id), `Session ${id}`);
        loop = s.loops.find((l) => l.memory)?.loopPath;
        if (!loop) return { sessionId: id, note: 'No loop in this session has observational memory.' };
      }
      const m = need(await src.memory(id, loop), `Loop ${loop}`);
      return {
        loop,
        contextWindow: m.contextWindow,
        state: m.state
          ? {
              observationTokens: m.state.observationTokens,
              generation: m.state.generation,
              bufferedChunks: m.state.bufferedChunks.length,
              bufferedTokensObserved: m.state.bufferedChunks.reduce((n, c) => n + c.tokensObserved, 0),
              thresholds: m.state.thresholds,
              utilization: m.state.utilization,
            }
          : null,
        gauges: m.gauges,
        perTurnCall: m.series,
        events: m.events.length,
      };
    },
  );

  tool(
    'list_memory_events',
    'Observational memory lifecycle events in order: observer and reflector runs (with outcome and the LLM call they made), swaps, activations, reflections, errors and gaps.',
    z.object({ sessionId, loopPath: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const events = need(await src.memoryEvents(id, args.loopPath), `Session ${id}`);
      return { sessionId: id, total: events.length, events: events.slice(-(args.limit ?? 100)).map(memoryEventRow) };
    },
  );

  tool(
    'get_memory_event',
    'One memory event with its content: the observations an observer run wrote, or for a reflection a line diff of the observations before and after.',
    z.object({ sessionId, id: z.string(), maxChars }),
    async (args, src) => {
      const sid = await resolveSession(src, args.sessionId);
      const events = need(await src.memoryEvents(sid), `Session ${sid}`);
      const e = need(events.find((x) => x.id === args.id), `Memory event ${args.id}`);
      const max = args.maxChars ?? DEFAULT_MAX_CHARS;
      const out: Record<string, unknown> = memoryEventRow(e);
      if (e.refs.observations) out['observations'] = clip(renderBlob(await src.blob(e.refs.observations)), max);
      if (e.refs.previous && e.refs.next) {
        const before = renderBlob(await src.blob(e.refs.previous));
        const after = renderBlob(await src.blob(e.refs.next));
        out['change'] = clip(
          foldDiff(diffLines(before, after))
            .map((l) => (l.op === 'fold' ? `  ··· ${l.count} unchanged lines` : `${l.op === 'add' ? '+' : l.op === 'del' ? '-' : ' '} ${l.text}`))
            .join('\n'),
          max,
        );
      }
      return out;
    },
  );

  tool(
    'list_alerts',
    'Alerts in a session (cache breaks, errors, retries, memory errors, safety blocks, permission denials, stream gaps), worst first, repeats grouped with the entities they point at.',
    z.object({ sessionId }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const alerts = need(await src.alerts(id), `Session ${id}`);
      return {
        sessionId: id,
        total: alerts.length,
        groups: groupAlerts(alerts).map((g) => ({
          severity: g.severity,
          kind: g.latest.kind,
          loop: g.latest.loopPath,
          message: g.latest.message,
          count: g.all.length,
          latestAt: new Date(g.latest.ts).toISOString(),
          targets: g.all.map((a) => a.target).filter(Boolean),
        })),
      };
    },
  );

  tool(
    'get_logs',
    "The app's captured log lines (Cortex's logger), newest last, filtered by level, loop or text.",
    z.object({
      sessionId,
      level: z.enum(['debug', 'info', 'warn', 'error']).optional().describe('Minimum level'),
      loopPath: z.string().optional(),
      contains: z.string().optional(),
      limit: z.number().int().min(1).max(2000).optional().describe('Default 200'),
    }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const rank = { debug: 0, info: 1, warn: 2, error: 3 } as const;
      let lines = need(await src.logs(id), `Session ${id}`);
      if (args.level) lines = lines.filter((l) => rank[l.level] >= rank[args.level!]);
      if (args.loopPath) lines = lines.filter((l) => l.loopPath === args.loopPath);
      if (args.contains) lines = lines.filter((l) => l.message.toLowerCase().includes(args.contains!.toLowerCase()));
      return {
        sessionId: id,
        total: lines.length,
        lines: lines.slice(-(args.limit ?? 200)).map((l) => `${new Date(l.ts).toISOString()} ${l.level} ${l.loopPath ?? '-'} ${l.message}`),
      };
    },
  );

  tool(
    'list_decisions',
    'Gate verdicts in order: permission rulings (who decided, how long the ask waited), Bash safety checks (the layer that blocked) and sandbox denials. Answers "why was this tool refused?".',
    z.object({
      sessionId,
      deniedOnly: z.boolean().optional().describe('Only denials and blocks'),
      kind: z.enum(['permission', 'safety', 'sandbox']).optional(),
      loopPath: z.string().optional(),
      toolCallId: z.string().optional(),
      limit: z.number().int().min(1).max(1000).optional().describe('Default 100, newest kept'),
    }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      let rows = need(await src.decisions(id), `Session ${id}`);
      if (args.deniedOnly) rows = rows.filter((d) => d.decision !== 'allow');
      if (args.kind) rows = rows.filter((d) => d.kind === args.kind);
      if (args.loopPath) rows = rows.filter((d) => d.loopPath === args.loopPath);
      if (args.toolCallId) rows = rows.filter((d) => d.toolCallId === args.toolCallId);
      return {
        sessionId: id,
        total: rows.length,
        denied: rows.filter((d) => d.decision !== 'allow').length,
        decisions: rows.slice(-(args.limit ?? 100)).map((d) => ({
          at: new Date(d.ts).toISOString(),
          kind: d.kind,
          decision: d.decision,
          tool: d.toolName,
          toolCallId: d.toolCallId,
          loop: d.loopPath,
          by: d.by,
          ...(d.reason ? { reason: d.reason } : {}),
          ...(d.command ? { command: clip(d.command, 300) } : {}),
          ...(d.waitMs !== null ? { waitMs: d.waitMs } : {}),
          ...(d.askId ? { askId: d.askId } : {}),
        })),
      };
    },
  );

  tool(
    'get_state',
    'The latest state snapshots the app reported (on attach and on request): topology, context, memory, duplex router, sub-agents, queues, MCP connections, skills, budget, usage, model resolution. Without `domain`, lists what is available.',
    z.object({ sessionId, domain: z.string().optional().describe('e.g. budget, mcp, skills, duplex, subagents, queues, resolution, usage, context, memory'), loopPath: z.string().optional(), maxChars }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const all = need(await src.state(id), `Session ${id}`);
      const where = (s: { loopPath: string | null }) => (s.loopPath ? `loop ${s.loopPath}` : 'agent');
      if (!args.domain) {
        return { sessionId: id, available: all.map((s) => ({ domain: s.domain, scope: where(s), at: new Date(s.ts).toISOString() })) };
      }
      const hits = all.filter((s) => s.domain === args.domain && (!args.loopPath || s.loopPath === args.loopPath));
      if (hits.length === 0) throw new ToolError(`${args.domain} snapshot${args.loopPath ? ` for loop ${args.loopPath}` : ''} not found. Call get_state without a domain to see what is available.`);
      const max = args.maxChars ?? DEFAULT_MAX_CHARS * 4;
      return {
        sessionId: id,
        snapshots: hits.map((s) => ({ domain: s.domain, scope: where(s), at: new Date(s.ts).toISOString(), data: JSON.parse(clipJson(s.data, max)) as unknown })),
      };
    },
  );

  tool(
    'get_duplex_log',
    "The duplex session log with handoff edges: what caused each entry and what it caused, the run it was written in, runs it started (with their first call), when a delivery reached the talker and in which call, and the talker tool call behind each directive. `root` returns one entry's causal tree.",
    z.object({
      sessionId,
      root: z.number().int().optional().describe('An entry seq: return it and everything it caused'),
      agentId: z.string().optional().describe('Whose log, when the process hosts several agents (seqs count per agent)'),
      exchangeId: z.string().optional(),
      type: z.string().optional().describe('utterance, reply, directive, delivery, lifecycle, ask, ask_answer, error, ...'),
      limit: z.number().int().min(1).max(1000).optional().describe('Default 100, newest kept'),
      maxChars,
    }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      let entries = need(await src.duplexLog(id), `Session ${id}`);
      if (entries.length === 0) return { sessionId: id, note: 'No duplex log: this session has no CortexAgent in duplex mode, or it was not attached while the log was written.' };
      if (args.root !== undefined) {
        entries = causalTree(entries, args.root, args.agentId);
        if (entries.length === 0) throw new ToolError(`Log entry ${args.root} not found.`);
      }
      else if (args.agentId) entries = entries.filter((e) => e.agentId === args.agentId);
      if (args.exchangeId) entries = entries.filter((e) => e.exchangeId === args.exchangeId);
      if (args.type) entries = entries.filter((e) => e.type === args.type);
      const max = args.maxChars ?? 600;
      const multiAgent = new Set(entries.map((e) => e.agentId)).size > 1;
      const shown = entries.slice(-(args.limit ?? 100));
      return {
        sessionId: id,
        total: entries.length,
        entries: await Promise.all(
          shown.map(async (e) => ({
            seq: e.seq,
            ...(multiAgent ? { agentId: e.agentId } : {}),
            at: new Date(e.ts).toISOString(),
            type: e.type,
            loop: e.loopPath,
            exchange: e.exchangeId,
            text: e.text !== null ? clip(e.text, max) : e.textRef ? clip(renderBlob(await src.blob(e.textRef)), max) : null,
            ...(e.data ? { data: e.data } : {}),
            ...(e.causedBy !== null ? { causedBy: e.causedBy } : {}),
            ...(e.causes.length ? { causes: e.causes } : {}),
            ...(e.writtenIn ? { writtenIn: e.writtenIn } : {}),
            ...(e.started.length ? { started: e.started } : {}),
            ...(e.delivered ? { delivered: e.delivered } : {}),
            ...(e.issuedBy ? { issuedBy: e.issuedBy } : {}),
          })),
        ),
      };
    },
  );

  tool(
    'search',
    "Full-text search over a session's recorded content: request messages, responses, tool arguments and results, duplex log text, the app's console lines, and observations. Each hit names where it was found (call and message index, tool call, log seq, memory event) with a snippet.",
    z.object({ sessionId, query: z.string().min(2), limit: z.number().int().min(1).max(500).optional().describe('Default 50') }),
    async (args, src) => {
      const id = await resolveSession(src, args.sessionId);
      const hits = need(await src.search(id, args.query, args.limit ?? 50), `Session ${id}`);
      return {
        sessionId: id,
        hits: hits.map((h) => ({
          kind: h.kind,
          at: new Date(h.ts).toISOString(),
          loop: h.loopPath,
          ...(h.callId ? { callId: h.callId } : {}),
          ...(h.index !== null ? { messageIndex: h.index } : {}),
          ...(h.toolCallId ? { toolCallId: h.toolCallId } : {}),
          ...(h.kind === 'console' ? { recordSeq: h.logSeq } : h.logSeq !== null ? { logSeq: h.logSeq, agentId: h.agentId } : {}),
          ...(h.memoryEventId ? { memoryEventId: h.memoryEventId } : {}),
          snippet: h.snippet,
        })),
      };
    },
  );

  tool(
    'get_blob',
    'Raw recorded content by hash (message, payload, response, tool arguments or result), rendered as text. The escape hatch when another tool returned a ref.',
    z.object({ hash: z.string(), maxChars }),
    async (args, src) => {
      const value = await src.blob(args.hash);
      if (value === undefined) throw new ToolError(`Blob ${args.hash} not found.`);
      return clip(renderBlob(value), args.maxChars ?? DEFAULT_MAX_CHARS);
    },
  );
}

/** JSON clipped to about `max` characters while staying valid: long strings shorten first. */
function clipJson(value: unknown, max: number): string {
  let json = JSON.stringify(value) ?? 'null';
  for (let limit = 2000; json.length > max && limit >= 50; limit = Math.floor(limit / 2)) {
    json = JSON.stringify(value, (_k, v: unknown) => (typeof v === 'string' && v.length > limit ? `${v.slice(0, limit)}… (${v.length} chars)` : v));
  }
  return json.length > max ? JSON.stringify({ clipped: true, chars: json.length, preview: json.slice(0, max) }) : json;
}

function sessionRow(s: SessionListItem) {
  return {
    sessionId: s.id,
    app: s.appName,
    pid: s.pid,
    state: s.state,
    source: s.source,
    startedAt: new Date(s.startedAt).toISOString(),
    endedAt: s.endedAt ? new Date(s.endedAt).toISOString() : null,
    cortexVersion: s.cortexVersion,
    calls: s.calls,
    costUsd: s.costUsd,
  };
}

