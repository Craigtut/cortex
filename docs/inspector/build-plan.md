# Inspector build plan

The whole system is the deliverable. The workstreams below are the order of construction, not separate releases. Milestones are integration boundaries where broad checks run.

## Packages

| Package | Contents |
|---|---|
| `packages/cortex` | `src/inspector/` (probe, recorder, connection, disk sink, snapshots, protocol) and instrumentation at the points in architecture.md. New export `@animus-labs/cortex/inspector`. No new dependencies |
| `packages/cortex-inspector` | Hub CLI, server, store, analysis, and the separate stdio MCP subcommand. Dependencies: `ws`, `@modelcontextprotocol/server` (MCP SDK v2), `zod`, and `@animus-labs/cortex` for protocol and recording support at runtime. |
| `packages/cortex-inspector/web` | React app, built by Vite into the hub's `dist/web` |

## Workstreams

### A. Protocol

Record envelope, every record kind, wire messages, the version constant, the canonical JSON and hashing function (shared by probe and hub). The `@animus-labs/cortex/inspector` export and its packaging check.

### B. Probe core

- State machine, the `active` gate, agent registry, typed `emit`.
- Recorder: envelope stamping, blob hashing with the WeakMap cache, redaction.
- Connection: dialing and backoff, key file read, HMAC handshake, `hello`, the bounded send queue, gap records, command dispatch.
- Disk sink.
- Config: the `inspector` key in `CortexAgentConfig` and `AgentLoopConfig`, `CONFIG_ROUTING`, the `CORTEX_INSPECT` env var.
- `CortexAgent.onInspectorStateChange` (attached and detached).
- Attach snapshots from existing getters.

### C. Instrumentation

In this order, since the first items unblock the most views:

1. LLM tap in `model-runtime.ts` with `InspectScope` plumbing from `pi-hooks.ts`, `DirectCompletions`, built-in tools and key validation.
2. Composition manifest in `ContextPipeline`, linked to calls.
3. Loop and tool events, forwarded from each loop's bridge.
4. Memory and compaction records.
5. Duplex: log forwarding, headline, dispatch composition, delivery decisions, router state.
6. Safety, sandbox, permissions and asks.
7. Sub-agents, errors and retries, budget, MCP connections, skills, tool persistence, deferred tools.
8. Logger capture.

Check the WeakMap hash cache assumption at step 1: find every site that mutates message objects in place (microcompaction, insertion cap, swaps) and either invalidate there or confirm new objects are produced.

### D. Hub

- CLI and key management.
- Server, with Host and Origin checks and session cookies.
- The `/app` endpoint and handshake.
- `AppSession` ingest, the SQLite store and migrations, recording import.
- Analysis: call summaries, cache verdicts, memory lifecycle, handoff edges (built: `analysis/duplex-log.ts`), decisions, state snapshots, search.
- HTTP API, the `/live` feed, selection.
- MCP server: stdio built ([agents.md](agents.md)); HTTP `/mcp` not built.
- Retention and pruning (built: `store/retention.ts`, `prune`, `rotate-key`).

### E. Web app

Scaffold (Vite, Panda, TanStack Router and Query, Zustand), API client and live feed, the shell (header, tabs, drawer, palette), then the design pass (D14), then the views. Overview, timeline and call inspector come first, then memory, context, cache, safety, duplex, state and console.

Built so far: the shell, Story, Context, Memory, Cache (`analysis/cache-report.ts`: turn calls per loop, breaks by cause, cost by loop and purpose, never-cached and expiry hints) Gates (`analysis/gates.ts`: the tool call funnel, decisions grouped per tool call, asks that waited for a person) and Timeline (`components/timeline/`: lanes per loop with tool calls and memory runs, a side-calls lane, directive and delivery edges, wall time or call order, wheel zoom and drag pan). Also built: the command palette (`lib/palette.ts`, ⌘K or `/`: views, actions, loops, exchanges, calls and tools by id or name, plus full-text hits that open the entity holding them), the exchange panel with its handoff trail (`lib/handoffs.ts`), and a virtualized console with a text filter. The loop panel shows reported state (`lib/loop-state.ts`: budget, slots and tools, skills, MCP servers, sub-agents, delivery queues, resolution notes), dated and refreshable while attached. Context compare and brushing the overview are next.

### F. Consumer integration

- Open: show an "inspector attached" indicator in the Cortex Code status line.
- Built: "The Inspector" in `docs/cortex/consumer-guide.md` explains the hard-off switch and the redact hook.
- Built: `npm run inspector` builds the packages and starts the hub from the repository root.

## Milestones

**M1. Data path complete.** A, B, C, D (minus the web assets). Every record kind flows from a real `CortexAgent` to the hub store. MCP answers every tool against live and recorded sessions. Run the full Cortex test suite, typecheck, the packaging check, and Windows runner validation of the probe (dialing, key file, disk sink paths).

**M2. Design approved.** Real sessions recorded. A maintainer has reviewed the visual direction, palette and mockups of the key views.

**M3. UI complete.** Every view in product-design.md works against live and recorded sessions. Playwright smoke run across views on a large recorded session.

**M4. Hardening.** Performance budgets measured (inert cost, attached overhead, hub ingest rate, UI on a 1,000-call session). Retention and pruning, gap handling under forced backpressure, reconnect behavior, key rotation.

## Testing

**Probe inert when off.** Structural tests, not timing:
- With no key file, no socket is opened and no timer stays referenced.
- With the gate inactive, a spy recorder receives nothing across a full scripted agent run.
- No capture-only allocation runs: hash and clone functions are spied and must never be called.
- Hard-off ignores `CORTEX_INSPECT`.

**Instrumentation at true scope.** Each record kind gets a test that drives the real path and asserts the record describes what actually happened:
- The manifest's segments match the message array the provider stub received.
- Breakpoint indices match the stamped payload.
- `llm.payload` equals what the stub saw.
- An abandoned stale transform pass emits no manifest.

**Negative tests need a positive precondition.** For example, "no manifest from a stale pass" first asserts that a normal pass in the same test does emit one.

**Authentication:**
- A fake hub without the key receives no `hello` and no records.
- A fake app without the key is dropped within the deadline.
- A reflected proof fails.
- A version mismatch fails readably on both sides.

**Backpressure.** A slow hub stub forces drops. The app's memory stays under the cap, a `stream.gap` record arrives with correct counts, and no record references a blob that was never sent.

**Hub:**
- Store round trips.
- Cache verdicts on constructed sequences (hit, each break cause, TTL miss, provider not caching).
- Memory reconstruction from a recorded stream equals the app's final `memory.state`.
- Recording import equals live ingest of the same stream.
- Host and Origin rejection.
- MCP tool contract tests.

**End to end.** A real `CortexAgent` (duplex and passthrough) running on a scripted provider stub. The hub runs in-process. Attach, run a conversation that triggers memory activation, a sub-agent, a permission ask and a cache break, then query every MCP tool and check the answers.

Use focused tests while building each workstream. Run broad suites and the platform matrix at milestones.
