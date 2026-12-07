# Session stream

> **STATUS: IMPLEMENTED.** Use `createSessionStream` from `@animus-labs/cortex`. Its first consumer is [`cortex exec`](../cortex-code/exec-mode.md).

A stable, serializable record of what a `CortexAgent` said and did, delivered as a sequence of plain JSON objects. Any consumer can turn it on: a headless CLI writes it to stdout as JSONL, a server forwards it over a socket, an eval harness scores it.

## Why Cortex owns it

Every consumer that runs an agent without a TUI needs the same thing: what was said, what was done, when the work finished, and what it cost. The facts all live in Cortex (the session log, the event bridge, memory callbacks, usage accounting), and the hard parts are Cortex knowledge:

- which loop produced an event
- what "finished" means in duplex
- which text is user-facing
- how usage composes across loops and restores

If each consumer projected these itself, each would get duplex subtly wrong in its own way, which is how most of the divergences in the facade's delegation table happened. So Cortex owns the projection and the schema. Consumers own the transport (stdout, a socket, a file).

## What makes it different from Claude Code and Codex output

`claude -p --output-format stream-json` emits the provider conversation itself: init, raw assistant and user messages with content blocks, and a final result. `codex exec --json` emits normalized items (`agent_message`, `command_execution`, `file_change`) with a started/updated/completed lifecycle, and turn events that carry token usage. Both describe one loop talking to one user.

A Cortex session is different in four ways, and the stream is shaped by them:

1. **It already has a provider-neutral record: the session log.** Every utterance, reply, directive, delivery, ask, answer, error, retry and lifecycle milestone has a monotonic `seq`, its producing `loopPath`, and a `causedBy` link to the entry that caused it. It's persisted and replayable. The stream carries log entries as they are instead of inventing a second vocabulary for the same facts.
2. **A session is several loops.** Talker, reasoner, sub-agents (`reasoner/task-7`), quick lookups (`lookup/L1`). Every event names its loop.
3. **Durable facts and churn are kept apart on purpose.** The log never grows at tool-call frequency (log-and-context.md). The stream keeps that split visible: events with a log `seq` are durable and replayable, everything else is activity that's gone once emitted.
4. **"Done" is defined.** The facade's `workSettled` predicate (conversation idle, no sub-agents, no parked deliveries, no pending asks) marks the end of a piece of work. The stream emits a `settled` event there, carrying the final reply and the usage for that span.

What we take from each:

- **From Codex:** a started/completed lifecycle for tool calls with stable ids, and normalized content instead of provider message shapes.
- **From Claude Code:** a closing summary with cost, turns and duration (Codex reports tokens only), and opt-in streaming text.
- **Ours alone:** loop identity, causation, wake class, settlement, memory events, resolution notes, usage per loop and per utility category.

## Relationship to the Inspector

The [Inspector](../inspector/README.md) has its own record protocol. The two serve different readers and are kept separate on purpose.

| | Session stream | Inspector protocol |
|---|---|---|
| Reader | Scripts, CI, eval harnesses, embedding apps | A developer debugging Cortex internals |
| Contract | Public, versioned, semantic | Developer-tool protocol, additive changes |
| Granularity | What was said and done | Every LLM call, context manifests, cache analysis, blobs |
| When on | Whenever a consumer subscribes | Dormant until a hub attaches or `CORTEX_INSPECT=record` |
| Cost | Bounded (tool output capped) | High volume, content-addressed blobs |

They project the same sources, and neither is built from the other. Where a concept is the same, the names are the same: `tool.call_start`, `tool.call_end`, `memory.swap`, `memory.error`, `memory.recovered`, `memory.gap`, `loopPath`, camelCase fields, and `SessionLogEntry` carried unchanged.

For evals the two combine: the session stream scores and costs a trial, and an Inspector recording of the same trial explains why it failed.

## API

```typescript
import { createSessionStream } from '@animus-labs/cortex';

const stream = createSessionStream(agent, {
  includeReasoning: false,      // working-tag text and thinking, off by default
  maxToolOutputChars: 8_000,    // per tool result; longer output is truncated
  maxToolArgChars: 8_000,       // per string argument value
});

const unsubscribe = stream.subscribe((event) => {
  process.stdout.write(JSON.stringify(event) + '\n');
});
```

- `subscribe` first emits `session.opened`, then live events. With `fromSeq`, it replays log entries from that seq (gaps and resets included), which is how a reconnecting client resumes.
- The stream holds no buffer of its own beyond what `subscribeLog` already bounds. A slow subscriber sees `log.gap`, as with the log.
- One stream per agent is typical. Several are allowed and independent.

## Events

Every event has `v` (schema version, an integer, currently 1), `type`, and `ts` (epoch ms). Order of emission is the order of occurrence. Log entries are append-then-emit, so an entry reaches the stream before the events of the run it triggers.

### Session

**`session.opened`**: emitted once per subscription.

| Field | Contents |
|---|---|
| `sessionId` | The id set with `setSessionId()`, or null |
| `mode` | `'duplex'` or `'passthrough'` |
| `loops` | One per resident loop: `{ loopPath, role ('talker' \| 'reasoner'), provider, modelId, thinkingLevel }` |
| `resolutionNotes` | The current `getResolutionReport()`. Tells a reader whether the session is the configuration they think it is (for example, a talker that fell back to the reasoner's model) |
| `cortexVersion` | The package version |

### Log

**`log.entry`**: `{ entry: SessionLogEntry }`, unchanged from `subscribeLog`. The entry types and what each means are documented in [cortex-agent.md](./cortex-agent.md#the-session-log). The ones a reader cares about most:

- `reply`: something the user was told. In duplex these come from the talker only.
- `delivery`: a reasoner result routed toward the conversation, with its `wake` class.
- `error`: a classified error, with `data.category` and `data.severity`.
- `lifecycle`: sub-agent spawns and completions, aborts, resolution notes.

**`log.gap`** and **`log.reset`**: the log's own gap and reset markers, unchanged.

### Activity

**`tool.call_start`**

| Field | Contents |
|---|---|
| `loopPath` | Producing loop |
| `toolCallId`, `toolName` | From the event bridge |
| `args` | Arguments, with string values over `maxToolArgChars` truncated |

**`tool.call_end`**

| Field | Contents |
|---|---|
| `loopPath`, `toolCallId`, `toolName` | As above |
| `isError`, `error?` | Failure flag and text |
| `durationMs` | Execution time (0 when the tool never ran, such as a blocked call) |
| `output` | Result text, capped at `maxToolOutputChars` |
| `outputChars` | Full length before the cap, so truncation is visible |

Tool calls from every loop are included, the talker's control tools too. A coding UI may hide talker tool calls, but a record shouldn't. Sub-agent calls carry the sub-agent's path.

**`memory.swap`**: an observational swap removed messages from a loop's context. `{ loopPath, trigger, removedCount, tokensBefore, tokensAfter }`. Emitted only when messages actually left context. An observe-only pass is not a swap.

**`memory.reflection`**: the reflector condensed a loop's observations. `{ loopPath, generation, compressionLevel, charsBefore, charsAfter }`. `ReflectionEvent` carries the observation text before and after, not token counts, so the stream reports lengths rather than estimating tokens.

**`memory.error`**, **`memory.recovered`**, **`memory.gap`**: `{ loopPath, info }` with the existing `MemoryErrorInfo`, `MemoryRecoveredInfo` and `MemoryGapInfo`, made plain data: the error becomes `{ name, message }` and the gap's `from` and `to` become epoch ms (or null).

**`reasoning`** (only with `includeReasoning`): `{ loopPath, source ('working' \| 'thinking'), text }`, once per turn that had any. `working` is working-tag content from `AgentTextOutput.working`. `thinking` is provider thinking text from the turn's message.

### Settlement

**`settled`**: work started and has now settled. Emitted each time `workSettled` becomes true after activity, so a long-lived session emits one per exchange.

| Field | Contents |
|---|---|
| `fromLogSeq`, `toLogSeq` | The log range this span covers |
| `finalReply` | `{ seq, content }` of the last `reply` entry in the span, or null if nothing was said |
| `replyCount` | Replies in the span. Duplex usually has more than one: an acknowledgment, then the result |
| `firstReplyMs` | From the span's first utterance to its first reply. The number duplex exists to improve |
| `durationMs` | From the span's start to settlement |
| `fatalError` | The last `error` entry in the span with `severity: 'fatal'`, or null |
| `usage` | Spend during this span, below |

Usage is a diff of the facade's composite usage taken at the span's start and at settlement, so restores never double-count:

```typescript
interface SettledUsage {
  total: { costUsd: number; turns: number; tokens: { input; output; cacheRead; cacheWrite } };
  perLoop: Record<string, SettledUsage['total']>;   // 'talker', 'reasoner', 'lookups'
  utility: Record<string, { calls: number; costUsd: number; tokens: {...} }>;  // 'observer', 'reflector', ...
}
```

`utility` matters for memory work: observer and reflector spend is how a memory system pays for itself, and comparing two systems on pass rate alone hides it.

## Duplex timing

The stream reports events as they happen. In duplex a typical exchange produces:

- the user's `utterance`
- the talker's acknowledgment `reply`, usually within a second
- a `directive` (spawn_task)
- the reasoner's tool calls and any memory swaps, as they happen
- a `delivery` with the result
- the talker's closing `reply`
- `settled`

A consumer that wants responsiveness renders replies as they arrive. One that wants the answer reads `settled.finalReply`.

## Streaming text (later)

Not in version 1. When it lands it will be a `reply.delta` event with user-facing text only. Duplex already has a sanitized stream (`talker_delta`), but passthrough has none: raw `response_chunk` events still contain working tags, and Cortex Code's TUI strips them itself (`session/assistant-stream.ts`). The fix is one facade-level user-facing delta stream in both modes, which the TUI then uses too. It's a separate change.

## Implementation notes

- Lives in `packages/cortex/src/session-stream/`, exported from the package root.
- Sources are existing surfaces only: `subscribeLog` (and `getLogEvents` for replay), the merged event bridge (`tool_call_start`, `tool_call_end`, `memory` for memory errors, recoveries and gaps, `turn_end` for reasoning), `onObservation`, `onReflection`, and `waitForWorkSettled`. No new instrumentation points. In passthrough the bridge is the loop's own and its events carry no `loopPath`, so the stream fills in the work loop's path (with a child's task id appended for sub-agent events).
- Three read accessors were added to the facade for it: `getUsageBreakdown()` (composite usage per loop), `mode`, and `getResidentLoops()` (each resident loop's path, role, model and thinking level).
- `onObservation` and `onReflection` cannot be unsubscribed, so a stream registers them once on first subscribe and ignores them while it has no subscribers. Create one stream per agent and subscribe to it as often as needed, rather than creating a stream per reader.
- A listener exception does not reach the agent or stop other listeners from receiving the event. Supply `logger` in the stream options to report it.
- Schema version: additive changes (a new event type, a new optional field) keep `v`. Readers ignore unknown types and fields. A breaking change bumps `v`.
- Tests drive a real `CortexAgent` over scripted loops in both modes and assert the stream's events, order, settlement and usage. A duplex test must show replies arriving before `settled` and `finalReply` being the talker's closing reply, not its acknowledgment.
