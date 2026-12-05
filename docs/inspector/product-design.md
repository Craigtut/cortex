# Inspector product design

What the inspector is for, how a developer moves through it, and what each view shows. Half of this project is figuring out what data exists. The other half is making a large, fast-moving pool of that data understandable quickly. This document covers the second half.

## Who it's for

1. **The Cortex developer** working on the framework or a consumer: tuning prompts, compaction, memory, duplex policy, caching. Knows Cortex's concepts and wants to see them, not a generic trace.
2. **Coding agents** helping that developer. They need the same data through MCP, and they need to know what the developer is looking at.

Not for end users of consumer apps. The inspector is a local development tool.

## The questions it answers

Every view exists to answer one of these quickly:

1. **What exactly did the model see?** For any call: every segment, every message, the raw payload.
2. **Why did it do that?** Trace a reply back to the context, injections and handoffs that produced it.
3. **Is caching working?** What was read from cache, what broke the prefix, how much the breaks cost.
4. **What is memory doing right now, and why?** What's observed, buffered, active and still raw; which threshold will fire next; what each observer and reflector run did.
5. **How do the talker and reasoner differ, and what crossed between them?**
6. **Why was this blocked or allowed, and who decided?**
7. **What state is everything in right now?** Slots, skills, MCP, budgets, sub-agents, queues.

## Design principles

- **Live first.** Attached sessions update in place. A "follow" mode keeps the newest activity in view. Recorded sessions use the same views.
- **Overview, then drill down.** Every screen starts with a summary that answers "is anything wrong" in a glance. Detail is one click away, never in the way.
- **One entity, many views.** A call is a single object reachable from the timeline, the cache view, the memory view and search. Opening it always shows the same inspector panel. Same for tool calls, memory runs, decisions and log entries.
- **Show causes, not just effects.** Every warning links to its cause: a cache break links to the segment that changed, a memory swap to the threshold that fired, a block to the layer that decided.
- **Geometry means tokens.** Wherever context is drawn, widths are proportional to tokens. Two bars of the same width hold the same amount of context.
- **Estimated versus measured is always visible.** Provider-reported numbers (usage, cache reads) are exact. Per-segment token counts are estimates calibrated to them. The UI marks which is which.
- **One color language.** Each segment kind has one color used everywhere: composition bars, timelines, diffs, the memory ribbon, legends. Learn it once.
- **Dense but calm.** A developer tool with lots on screen, a restrained palette, monospace for content, color reserved for meaning.
- **Keyboard first, deep links everywhere.** A command palette, arrow-key navigation through calls, and a URL for every entity and view.
- **Agent parity.** Anything you can see, an agent can fetch, and an agent can ask what you're looking at.

## Segment color language

| Segment | Meaning |
|---|---|
| System | System head: base prompt plus Cortex operational rules |
| Tools | Tool declarations |
| Slot | Consumer slots, each labeled by name |
| Observations | The `_observations` slot (active observational memory) |
| History | Older conversation, before the history boundary |
| Stable injection | Ephemeral context and loaded skills: stable within a turn, inside the cached prefix (BP3) |
| Volatile injection | Background task state: churns every tick, after BP3 |
| Headline | The talker's status block (duplex only) |
| Tick | The current tick's messages |

The palette is set in the design pass (below). The constraint now: nine distinguishable categorical colors that work in dark and light themes, with history and tick in a neutral family because they dominate most requests.

## Information architecture

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ ● Animus  pid 4121  attached          $0.42   cache 87%   ⚠ 3 alerts   ⌘K   │  session header
├────────────┬─────────────────────────────────────────────────┬───────────────┤
│ SESSIONS   │  Overview  Timeline  Context  Memory  Cache     │  INSPECTOR    │
│ ● Animus   │  Safety  Duplex  State  Console                 │  (drawer)     │
│ ○ cortex   │ ─────────────────────────────────────────────── │               │
│   recorded │                                                 │  the selected │
│            │              active view                        │  call, tool   │
│ AGENTS     │                                                 │  call, memory │
│  a1 duplex │                                                 │  run, entry…  │
│   talker   │                                                 │               │
│   reasoner │                                                 │               │
│    task-7  │                                                 │               │
└────────────┴─────────────────────────────────────────────────┴───────────────┘
```

- **Left rail.** Sessions (live, connected but not attached, recorded), then the agents and loops of the selected session. Picking a loop filters the views to it, and "all loops" is the default. A connected session shows an Attach button. Attaching is the moment instrumentation turns on.
- **Session header.** Live state, cost so far, overall cache hit rate, an alert count (cache breaks, safety blocks, memory errors, retries, budget warnings, stream gaps), and the command palette.
- **View tabs.** Overview, Timeline, Context, Memory, Cache, Safety, Duplex (duplex sessions only), State, Console.
- **Inspector drawer.** Opens any entity in place, without leaving the current view. It can be popped out to a full page. Every entity has a route: `/s/:session/call/:callId`, `/s/:session/memory/:loop/run/:runId`, and so on.
- **Time range.** Shared across views. Brushing a range on the timeline filters the others, and the range lives in the URL.
- **Command palette (⌘K).** Jump to a call by id, a loop, a view; search content; attach and detach.

## Views

### Overview

The landing view for a session. It answers "what's running and is anything wrong".

- **Topology.** The agent's loops as a small diagram: talker and reasoner side by side with the session log between them, sub-agents and lookups hanging off the reasoner. A loop pulses while a call is in flight, and edges flash when a directive or delivery crosses.
- **Loop cards**, one per loop:
  - state, model, and current context size against the window, drawn as a mini composition bar
  - cache hit rate and cost
  - memory gauges: utilization against activation, observation tokens against reflection
- **Alerts feed.** Newest first. Each alert links to its cause.
- **Activity strip.** Calls per minute by loop, so bursts and stalls are visible.

### Timeline

The main way to move around a session in time. Swimlanes, modeled on Temporal's timeline view.

- **Lanes.** One per loop (talker, reasoner, each sub-agent and lookup), plus a Memory lane per loop that has memory activity, and a Side calls lane for WebFetch, classifier and consumer one-shots.
- **Calls** are bars colored by purpose, with tool calls nested beneath them. A bar's fill shows the share of input read from cache.
- **Markers:**
  - cache breaks: a notch at the call
  - safety decisions: shield glyphs, red for blocks
  - permission waits: a hatched span while waiting on a person
  - memory events: observer and reflector runs as bars, activation and swap as diamonds
  - stream gaps: a dashed region
- **Edges** cross lanes for directives (talker to reasoner) and deliveries (reasoner to talker), labeled with the wake class.
- **Interaction.**
  - Zoom and pan with the trackpad.
  - Brush to set the shared time range.
  - Click to open in the drawer.
  - Toggle between a time axis and a compact sequence (order only).
  - Follow mode pins to now.

### Call inspector

The core view, shown in the drawer or as a page. One LLM call.

- **Header.** Loop, purpose, model, start, duration, time to first token, input and output tokens, cost, stop reason, cache verdict. Plus links to the run, the triggering tool call (for side calls), and the previous and next call in the loop.
- **Composition bar.** The whole request as one horizontal bar, segment widths proportional to tokens. Overlays:
  - the measured cached prefix, as shading from the left
  - breakpoint ticks where Cortex stamped them
  - the divergence marker against the previous call in this loop

  Hovering a segment shows its name, tokens, and whether it changed since the previous call.
- **Tabs:**
  - **Composition.** Messages grouped under their segments, each group collapsible, with per-message token estimates. New-since-previous badges. Ghost rows for messages this request's compaction removed, each labeled swap, microcompacted or failsafe.
  - **Diff.** Against the previous call in the same loop (or any chosen call), at segment level first, then message level. The first divergence is highlighted with its cause.
  - **Payload.** The provider-native request, exactly as sent.
  - **Response.** The assistant message: text, thinking, tool calls, usage.
  - **Timing.** Request, first token, done, and for agentic turns the tool executions that followed.

### Context

Compares the talker's and the reasoner's context, and shows how context changes over time.

- **Side by side.** The latest request composition of two loops (talker and reasoner by default) at the same moment, with a time scrubber. Segments that are identical in both (shared slots, the shared base prompt) are linked visually, so it's obvious what's shared and what's unique. The talker's headline block and the reasoner's dispatch messages stand out.
- **Composition over time.** A stacked area chart per loop: tokens per segment kind for each call. It shows growth, observation swaps cutting history, observations growing, reflection shrinking them, and injections churning.
- **Handoff trail.** Pick a directive and see its path: talker tool call, then the directive entry, then the composed dispatch message, then the reasoner request that contains it. Pick a delivery to see the reverse path into the talker's context.

### Memory

The full observational memory lifecycle, per loop.

- **Live state:**
  - Active observations: rendered text, tokens, generation.
  - Buffered chunks, each with the history range it covers and the tokens it observed.
  - The unobserved tail and the verbatim tail.
- **History ribbon.** The loop's conversation as a horizontal ribbon of messages, token-proportional, colored by memory state:
  - swapped out (gone from context, represented by observations)
  - observed and still in context
  - buffered (covered by a chunk, not yet active)
  - unobserved
  - verbatim tail

  This makes "what does the model still see raw" a glance.
- **Trigger gauges.** Each gauge shows its current value, its threshold, and the projected point it will fire:
  - unobserved tokens against the buffer interval: next observer run
  - context utilization against the activation threshold: next activation and swap
  - observation tokens against the reflection threshold, with the reflection buffer activation mark: next reflection
- **Lifecycle timeline:**
  - observer runs, from input range to resulting chunk
  - activations, where chunks become active and messages swap out
  - reflections, showing generation n to n+1 with tokens before and after
  - errors, recoveries and gaps

  Clicking a run opens its LLM call. A reflection opens a text diff of the observations before and after.

### Cache

Whether caching is working and what breaks it, per loop.

- **Call strip.** Each call as a stacked bar of input tokens: read from cache, written to cache, uncached. Verdict markers on top: cold, hit, break, miss, partial.
- **Break summary.** Breaks grouped by cause with counts and lost tokens (for example: 7 observation swap, 3 slot `memory` changed, 2 TTL expired). This shows which parts of Cortex cost the most cache.
- **Miss hints.** Time since the previous call against the configured retention, and "this model never reported a cache read" when the provider isn't caching.
- Clicking a break opens the call inspector's Diff tab at the divergence.

### Safety and permissions

Every gate a tool call went through.

- **Funnel.** Tool calls requested, then past permissions, then past Bash safety layers, then executed, then sandbox-denied. Each stage is clickable.
- **Decision table.** Time, loop, tool, an argument summary, and the gate that decided:
  - which Bash layer (0 catastrophic floor through 7 classifier)
  - permission mode, consumer hook, user, or duplex broker
  - sandbox

  Plus outcome, wait time for a person, and links to the tool call and, for Layer 7, the classifier's LLM call.
- **Asks.** Duplex permission asks with their full lifecycle: opened, voiced, answered, timed out, dropped.

### Duplex

The conversation between the loops, for duplex sessions.

- **Sequence diagram.** Talker lane, session log lane, reasoner lane. Shows utterances and replies, directives with receipts, deliveries with wake class and the scheduler's decision (delivered, held, degraded, absorbed), asks voiced and answered, lifecycle notes (dispatch refused, budget breached).
- **Headline history.** The headline block the talker saw on each call, diffable.
- **Router gauges.** Interrupt token bucket, pending deliveries, dispatches this turn and this exchange.

### State

Live panels for the rest of the internals, updated while visible: slots and their contents, skills (advertised and loaded), MCP servers (connection state, tools), budgets, sub-agents, delivery queues and dead letters, pending asks, session usage by category, the resolution report.

### Console

Scoped log lines with level and loop filters. Every line that refers to an entity links to it.

## The agent experience

- **Same data.** The MCP tools in architecture.md cover every view's data.
- **What I'm looking at.** The UI publishes its selection to the hub: the open entity, the time range, the active view and loop. `get_selection` returns it, so "look at the call I have open" works with no copying of ids.
- **Copy for agent.** Every entity has a button that copies a short reference (`inspector:call/c-8f2a`) to paste into an agent chat. `get_call` and friends accept it.
- **Sized for context windows.** Tools return summaries and refs by default and expand content only on request.

## Design process

Following D14:

1. The data path is built first, and real Cortex Code sessions are recorded: a long duplex conversation with memory activation and reflection, sub-agent work, permission asks, a few deliberate cache breaks.
2. A design pass against those recordings. Visual direction, the segment palette, and mockups of the overview, call inspector, memory view and context comparison. Craig reviews these before the full UI build.
3. The UI build, using the recordings as development fixtures. The hub can serve an imported recording, so every view is built against real shapes and real volumes.

## UI stack

| Concern | Choice |
|---|---|
| Framework | React with Vite |
| Routing | TanStack Router (typed routes, search-param state for time range and filters) |
| Server data | TanStack Query, invalidated by the `/live` feed |
| UI state | Zustand: selection, follow mode, panel layout, theme |
| Styling | Panda CSS, with the segment palette and spacing as tokens |
| Motion | Motion, for state transitions and live pulses only. Respects reduced motion |
| Icons | Phosphor |
| Long lists | TanStack Virtual for message lists, call lists and the console |
| Charts and timeline | Custom SVG (canvas if profiling demands it). Off-the-shelf chart libraries don't fit the timeline or the composition bar |
