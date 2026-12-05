# Inspector decisions

Each entry: what was decided, why, and what was rejected. Dates are when the decision was made with Craig.

## D1. A Cortex-specific record format and protocol, not OpenTelemetry at the core (2026-12-05)

The core data model is Cortex's own: calls, composition manifests, memory runs, duplex entries, safety decisions, live state.

**Why.** The questions the inspector exists to answer are about Cortex concepts. OTel GenAI conventions are still at Development stability, flatten context into `gen_ai.input.messages`, model memory as store CRUD, tell instrumentations not to emit `invoke_agent` for internal delegation (which is exactly what talker and reasoner are), only emit spans once they finish (no live state), and have no command channel.

**Rejected.** Emitting OTel and using Phoenix or Langfuse as the viewer: fast to stand up, but it shows call lists and token counts, not composition, swaps or handoffs. An OTel exporter may be added later as an adapter over the same records.

## D2. The hub listens; apps dial out (2026-12-05)

The hub listens on one fixed, configurable localhost port (default 9737). A dormant Cortex process tries to connect every few seconds. Once connected and authenticated it announces itself and sits idle until the hub sends `enable`.

**Why.** One fixed port works for the hub because there is one per machine. It can't work for apps, since several Cortex processes run at once, so app-side listening needs random ports plus an address book (a registry file). With hub-listens the listening socket only exists while the inspector is open, instead of in every Cortex process all the time. Commands still flow hub to app: only the side that opens the socket changes. React DevTools and Reactotron use the same model.

**Rejected.** App listens on a random port with a registry file (Chrome's `DevToolsActivePort`): needs a file as an address book and leaves a listener in every consumer process. App listens on a fixed port: collides with multiple processes. OS signals (Node's SIGUSR1 pattern): no equivalent on Windows.

## D3. No files in the connection path (2026-12-05)

Discovery and activation are in memory over the connection. Nothing watches a file and no file signals anything.

The one file involved is the shared key (D5). It's a credential at rest, like an SSH key, read when dialing. Its existence changes nothing at runtime beyond enabling dialing.

## D4. Attaching turns instrumentation on (2026-12-05)

Instrumentation is inert until a hub sends `enable` (or disk recording is on, D7). On attach the app sends a snapshot of current state so the view is complete immediately: topology, each loop's current context, memory state, the session log replay, sub-agents and the rest of `state`. Detach turns instrumentation back off.

**Accepted cost.** LLM calls made before attaching are not captured. The snapshot covers current state, and the duplex session log (up to 10,000 entries) recovers duplex history. Disk recording covers the cases that need everything from process start.

## D5. Mutual HMAC authentication with a shared key; no key, no dialing (2026-12-05)

The hub generates a 32-byte key on first run at `~/.cortex/inspector/key` (owner-only). Both sides prove knowledge of it by challenge-response before anything else is sent. A Cortex process only dials if the key file exists. See security.md.

**Why.** Any process could listen on the fixed port first. Without hub authentication a squatter would receive `hello` and could send `enable`. With it, a squatter gets nothing. The key-file gate keeps end-user machines silent by default.

## D6. In-app memory is always bounded; durability lives in the hub or on disk (2026-12-05)

Attached apps stream records out through a small send buffer. If the hub falls behind, the app drops records and emits a gap record instead of growing. Message bodies are content-addressed and sent once per connection. The hub writes everything to SQLite.

**Why.** Each request resends the whole conversation, so naive capture grows quadratically with session length. Dedupe brings it to roughly linear; bounding the buffer keeps the app's footprint flat.

**Rejected.** An unbounded or large in-memory ring for "capture from start": it either grows without limit or discards the start, which is the part you wanted.

## D7. Disk recording for hubless capture (2026-12-05)

`CORTEX_INSPECT=record` turns instrumentation on at process start and writes the same record stream to `~/.cortex/inspector/recordings/<id>/` (JSONL plus deduped blobs), or under `CORTEX_INSPECT_DIR` when set. The evals harness (docs/evals/) uses this for per-trial post-mortems, set in the trial container. The hub imports recordings and shows them like a live session.

**Why.** Startup, long unattended runs, crashes and test runs need capture without a hub attached. It's the same records with a different sink, so it costs little.

The env var is only a debugging switch. It carries no credential, so the no-env-var-auth rule doesn't apply.

## D8. Browser UI with React (2026-12-05)

Served by the hub on localhost. Stack: React, Vite, TanStack Router, TanStack Query, Zustand, Panda CSS, Motion, Phosphor icons, TanStack Virtual for long lists. Craig's stated preferences; the router choice was left open and TanStack Router fits the rest of the stack.

**Rejected.** A desktop shell (Electron or Tauri): packaging cost with little gain for a local developer tool.

## D9. No replay or control commands for now (2026-12-05)

Replaying a recorded request with edited context, pausing before the next call, and similar control features are out of scope. The protocol leaves room for commands, so they can be added if a real need appears.

## D10. Local only (2026-12-05)

The inspector is a local development tool. No remote hub addresses, TLS or remote auth. Revisit if production debugging on another machine becomes a need.

## D11. Explicit attribution scope, not AsyncLocalStorage (2026-12-05)

Every model call carries an `InspectScope` (agent, loop path, run id, purpose) passed explicitly by the two call paths (`pi-hooks.ts` and `DirectCompletions`).

**Why.** Every call already funnels through `ModelRuntime`, which can't see who called. The two callers know exactly who they are. Explicit plumbing is easy to test. AsyncLocalStorage can be layered on later if a side call needs linking to the specific tool call that caused it.

## D12. Provider-agnostic cache analysis (2026-12-05)

Cache verdicts come from two provider-independent sources: Cortex's own prefix fingerprints (what changed between consecutive requests, and which segment) and pi-ai's normalized usage (`cacheRead`, `cacheWrite`, `input`). Breakpoint markers appear only where Cortex sets them (Anthropic). No per-provider cache rules are maintained. See architecture.md.

## D13. The record types live in Cortex (2026-12-05)

The protocol types are part of `@animus-labs/cortex` and exported at `@animus-labs/cortex/inspector`. The hub and web app import them. Cortex never imports the hub, which keeps the sanitized boundary.

## D14. Design the UI against real captured data (2026-12-05)

The data path is built first. Real Cortex Code sessions are captured (duplex, memory activation, sub-agents, cache breaks), and the UI design pass happens against those recordings, with Craig reviewing layout and the key views before the full UI build. This is ordering inside one build, not a separate phase.
