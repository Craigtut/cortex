# Inspector product design

What the inspector is for, how a developer moves through it, and what each view shows. Half of this project is capturing what happens inside Cortex. The other half, this document, is making a large, fast-moving pool of that data understandable at a glance, while every detail stays one or two clicks away.

## Who it's for

1. **The Cortex developer** working on the framework or a consumer: tuning prompts, compaction, memory, duplex policy, caching. Knows Cortex's concepts and wants to see them, not a generic trace.
2. **Coding agents** helping that developer. They need the same data through MCP, and they need to know what the developer is looking at.

Not for end users of consumer apps. The inspector is a local development tool.

## The questions it answers

People arrive with a symptom, not a record kind. The entry points are built around these questions, roughly in order of how often they're asked:

1. **Why did it say or do that?** Trace a reply back to the context, injections and handoffs that produced it.
2. **What exactly did the model see?** For any call: every part of the context, every message, the raw payload.
3. **Why is it slow or expensive?** Where wall time and money went, call by call and tool by tool.
4. **What does memory hold, and why did it forget something?** What's observed, swapped out, buffered and still raw; what fires next.
5. **Is caching working?** What was read from cache, what broke the prefix, what each break cost.
6. **What crossed between the talker and the reasoner?**
7. **Why was this blocked or allowed, and who decided?**
8. **What state is everything in right now?**

## The mental model the UI teaches

Cortex, seen from above, is one sentence:

> A **conversation** is produced by **loops** (talker, reasoner, sub-agents) that make **calls**. Each call's input is a **context window** built from **parts**. Over time **memory** folds old history into observations, the **cache** makes the stable front of the window cheap, and **gates** decide what tools may do.

Every noun in that sentence is a first-class thing in the UI, with its own glyph, color and inspector panel. A developer who uses the inspector for ten minutes should be able to say that sentence back. The structure of the screen is the explanation.

## The abstraction ladder

Five levels, from glance to raw. Each level has a compact form that appears inside the level above it, so the user always sees the next level down in summary before choosing to open it.

| Level | Unit | Answers | Compact form used one level up |
|---|---|---|---|
| 1. Session | The whole process | Is it healthy? What's it doing? What has it cost? | Session row on the landing page, with live dot and cost |
| 2. Exchange | One user message and everything it caused, until work settles | What happened when I said this? | Exchange card in the Story |
| 3. Run | One loop's agentic run: its calls and tool calls | How did this loop get to its answer? | Run block in the exchange strip and on the timeline |
| 4. Call | One LLM request and its response | What did the model see, what changed, what came back? | Call glyph: a micro context bar with cache shading |
| 5. Content | Messages, payloads, blobs | The exact bytes | Collapsible rows inside the call inspector |

The **exchange** is the key abstraction. Developers think in "I asked it X and it did Y", not in call ids. In duplex an exchange is the chain the session log already records by causation: the user's utterance, the talker's reply, any directive, the reasoner runs it caused (by cause tags), their deliveries, and the talker's follow-up speech. In passthrough it's the facade prompt and the run that served it. Background work that outlives its exchange stays attached to the exchange that started it, drawn as a tail that keeps going.

## Design principles

- **Start from the conversation.** The landing view is what the user of the agent saw, with the machinery underneath. Time-based and resource-based views are one click away for questions the conversation can't frame.
- **Summary, then detail, then raw.** Every panel opens on a summary that answers "is anything wrong" in a glance. Detail expands in place. Raw content (JSON, payloads) is always the last level, never the first.
- **One entity, one panel.** A call, tool call, memory run, decision, exchange or loop opens the same inspector panel from wherever it's clicked: story, timeline, chart, search or a link in a log line.
- **Quiet when normal, loud when not.** Normal activity is drawn in neutrals and recedes. Color and weight go to what needs attention: cache breaks, errors, blocks, retries, stream gaps, memory failures, budget pressure.
- **Every anomaly links to its cause.** A cache break links to the part of the context that changed and why. A swap links to the threshold that fired. A block links to the layer that decided.
- **Say it in a sentence.** Each call, exchange, memory event and decision carries a one-line plain-English summary computed from the data, such as "Reasoner call 7 read 21.3k of 23.1k input tokens from cache. Memory swapped 14 messages out before it." Sentences are deterministic templates, never model output.
- **Geometry means tokens.** Wherever context is drawn, width is proportional to tokens. Two bars of the same width hold the same amount of context.
- **Measured versus estimated is always visible.** Provider-reported numbers (usage, cache reads) are exact. Per-part token counts are estimates calibrated to them, and the UI marks them with a tilde.
- **One color language.** Each context part has one color, used in every bar, chart, ribbon, diff and legend. Learn it once.
- **Fold repetition.** Runs of similar things collapse into one counted chip ("Read ×7 · Grep ×3"). Unchanged context folds into "38 messages unchanged since call 6". Expanding is always one click.
- **Live first, calm while live.** New activity appears in place. Follow mode keeps the newest exchange in view and pauses itself the moment the user scrolls or selects, so the screen never moves under the cursor.
- **Keyboard first, deep links everywhere.** Command palette, arrow keys through calls and exchanges, and a URL for every entity, view and time range.
- **Agent parity.** Anything a person can see, an agent can fetch through MCP, and an agent can ask what the person is looking at.

## The context bar

The atom of the whole UI. One horizontal bar that stands for one request's context window.

```
 ┌──────────────────────────────────────────────────────────────────────────┬───────────────┐
 │▓▓▓▓▓ system │▒▒ tools │░ slots │▓▓▓ observations │ history ···· │ inj │ turn ░░░░│   (free)      │
 └──────────────────────────────────────────────────────────────────────────┴───────────────┘
   ████████████████████████████████████████████▏ cached (measured)       ↑ activation   ↑ window
                 ▲bp2                       ▲bp3
```

- **Segments**, width proportional to estimated tokens, in the context part colors below.
- **Cached prefix**: an underline (or a light veil in compact sizes) from the left edge, as long as the measured cache read. Prefix caches across providers are front-to-back, so this is valid without per-provider rules.
- **Capacity frame**: the bar sits inside a frame as wide as the model's context window (or `contextWindowLimit`). Free space is visible as empty frame.
- **Threshold ticks** on the frame: memory activation, and the failsafe line.
- **Breakpoint ticks** where Cortex stamped cache breakpoints (Anthropic only).

It renders at three sizes: a 4 px micro bar inside list rows and call glyphs, a 16 px bar in loop cards and exchange details, and a full-size interactive bar in the call inspector with hover labels per segment. The same component, the same colors, at every size.

## Context part colors

Five hues plus neutrals, validated for adjacent-pair separation under color-vision deficiency on the brand's carbon surface (dataviz validator, OKLab). The interface around them follows the Cortex brand (docs/brand-vision.md), so the brand's signal colors keep their meaning: acid for success and live, amber for running and warnings, cinnabar for errors. No context part uses those.

| Part | Color | Meaning |
|---|---|---|
| System | blue `#338ced` | System head: base prompt plus Cortex operational rules |
| Tools | light blue `#84b9f3` | Tool declarations. A lighter step of the system blue, since pi declares tools inside the system head |
| Slots | aqua `#00a888` | Consumer slots, each labeled by name |
| Observations | violet `#9887ef` | Active observational memory. Violet means memory everywhere in the UI |
| History | neutral gray | Older conversation, before the history boundary |
| Stable injection | magenta `#e24d8b` | Ephemeral context and loaded skills, inside the cached prefix |
| Headline | gold `#d28e05` | The talker's status block of running work (duplex only) |
| Volatile injection | magenta, hatched | Background task state that churns every tick. Same hue as stable injection: both are injections and differ only in how often they change |
| Current turn | light neutral | The current tick's messages |

History and the current turn are neutral because they dominate most requests. Status (good, warning, serious, critical) always pairs color with an icon and a label, and red appears only for breaks, errors and blocks.

## Information architecture

```
┌───────────────────────────────────────────────────────────────────────────────────────┐
│ ● fixture-duplex  pid 95897  live  [main · model]   $0.31 · cache 84% · ctx 52% · ⚠ 2 │ header
├───────────────────────────────────────────────────────────────────────────────────────┤
│ talker    ▁▂▃▄▅▆▅▃▄▅▆▇▆   context size per call, colored by part,                      │ overview
│ reasoner  ▂▃▅▆▇█▅▆▇█▆▇█   with cache line and markers. Brush = time range             │ strip
├────────────────────────────────────────────────────────────────────┬──────────────────┤
│ Story  Context  Memory  ·  Timeline Cache Gates   [all|talker|reas.]│ INSPECTOR        │
│ one-line intro to the view                                         │                  │
│                     active view                                    │ selected entity  │
├────────────────────────────────────────────────────────────────────┴──────────────────┤
│ ▸ Console  ·  reasoner: Tool Read finished in 52 ms                    info 93  warn 1 │ drawer
└───────────────────────────────────────────────────────────────────────────────────────┘
```

The loop chip appears only for single-loop sessions; the loop filter only for multi-loop ones. Views not built yet show as dimmed tabs marked "soon".

- **Header.** App name, process, live state, then four health numbers: cost so far, cache read share, the fullest loop's context use, and an alert count. Each number opens the view that explains it. The command palette sits at the right.
- **Loops.** There is no loop rail. A single-loop session (passthrough, the common case) shows one loop chip in the header that opens the loop inspector, and no other loop chrome. A multi-loop session adds a segmented filter at the right of the view tabs (all loops, talker, reasoner, sub-agents in a menu). Filtering and inspecting are separate actions: the filter narrows every view, and a loop's name in the overview strip opens its inspector. Sessions are listed on the landing page. A connected but unattached session shows an Attach button in the header; detaching asks once inline, because it stops recording.
- **Overview strip.** Always visible above the views: a thin chart per loop of context size per call, colored by part, with the cache line and markers for swaps, reflections, breaks and errors. It scales to the loop's peak context, not the model window, so a small session is still readable. It's the minimap of the session. Brushing it sets the shared time range, and the views follow.
- **Views.** Six lenses on the same session, ordered by how often each question comes up: Story, Timeline, Context, Memory, Cache, Gates. All share the loop filter, the time range and the selection.
- **Inspector.** A right-hand panel that opens any entity in place without leaving the view. It can be widened or popped out to a full page. Each entity has a route: `/s/:session/call/:callId`, `/s/:session/exchange/:id`, `/s/:session/loop/:path`.
- **Console drawer.** Collapsed to one line (the latest log line and level counts). Opens from any view, like a browser devtools console drawer.

Two earlier tabs are gone. Duplex is not a separate tab: handoffs are the spine of the Story and the edges of the Timeline. State is not a tab either: live state belongs to the entity that owns it, so it lives in the loop inspector (context, memory, slots, skills, budget) and the session inspector (MCP servers, sub-agents, queues, dead letters, pending asks).

## Views

### Story (the landing view)

The conversation as exchanges, with the machinery underneath each one. Answers "why did it say that" and "what happened when I asked this".

```
 ┌──────────────────────────────────────────────────────────────────────────────────────┐
 │ 4  You  Run `git log --oneline -5` and tell me the most recent commit subject.  6.1s │
 │    ├ talker ▸ "On it, checking the log."                                        $0.01│
 │    │   ↓ directive                                                                   │
 │    ├ reasoner  ▮▮▮  Bash ⧗0.9s   (2 calls · 1 tool · cache 91%)                      │
 │    │   ↑ delivery (when idle, held 0 ms)                                             │
 │    └ talker ▸ "The latest commit is: docs(cortex): document credential status…"      │
 │      ◆ memory buffered 3.1k tokens                                                   │
 └──────────────────────────────────────────────────────────────────────────────────────┘
```

- **Collapsed card**: the user's message, the final reply, duration, cost, and a one-line process strip of glyphs: which loops ran, call count, grouped tool chips, memory events (violet diamonds), alerts (red). Most exchanges need nothing more.
- **Expanded card**: a vertical sequence of what happened, one row per step: talker speech, directive, reasoner run with its calls and tool calls, sub-agent branches, deliveries with the scheduler's decision (delivered on interrupt, at a lull, held, degraded), asks voiced and answered, memory runs. Each step has its sentence and opens in the inspector.
- **Live**: the in-flight exchange sits at the bottom with a progress state (which loop is working, current call streaming). Background work still running from an older exchange shows as a live tail on that card.
- **Filters**: alerts only, loop, tool name, free text.

### Timeline

All activity on a time axis, for questions about latency, concurrency and "what was happening when".

- **Lanes**: one per loop (talker, reasoner, each sub-agent nested under its parent), a thin memory lane under each loop with memory activity, and a side-calls lane (WebFetch, classifier, one-shots). Lanes collapse to a single row of glyphs.
- **Calls** are bars. The left part of each bar is filled in proportion to cache read, so cold and broken calls stand out as hollow. Tool executions hang beneath their call as thinner bars. Permission waits are hatched.
- **Markers**: cache breaks (red notch), safety blocks (shield), memory runs (violet bars) and swaps (violet diamonds), errors and retries, stream gaps (dashed region).
- **Edges** cross lanes for directives and deliveries.
- **Interaction**: pan and zoom with the trackpad, brush to set the time range, click to inspect, follow mode pins to now. A toggle switches the axis from wall time to call order, which keeps fast bursts readable.

### Context

What the model sees, and how that changes. Per loop, or two loops side by side.

- **Context river**: a stacked area per loop with one step per call, each band a context part. Overlaid: the measured cache read as a line, the window limit and the memory activation threshold as horizontal rules. This one chart tells the session's whole context story: history growing, swaps cutting the history band while the observations band grows, reflections shrinking observations, injections churning, and the cache line dropping at each break. Hover shows a call; click opens it.
- **Compare**: the latest context bar of two loops (talker and reasoner by default) at the same moment, stacked and aligned, with shared parts (the same slot, the same base prompt) linked by a band. A time scrubber moves both.
- **Handoff trail**: pick a directive or delivery and see its path through both contexts: the talker's tool call, the log entry, the dispatch message, the reasoner request that carries it, and the reverse for deliveries.

### Memory

The observational memory lifecycle, per loop.

- **Ribbon**: every message the loop has ever had, left to right, token-proportional, colored by memory state: swapped out (now represented by observations), observed but still in context, buffered (covered by a chunk not yet active), unobserved, and the verbatim tail. "What does the model still see raw" becomes a glance.
- **Gauges**, each a filled track with the threshold marked and the projected firing point:
  - unobserved tokens against the buffer interval: the next observer run
  - context use against the activation threshold: the next swap
  - observation tokens against the reflection threshold, with the reflection buffer mark: the next reflection
- **Lifecycle lane**: observer runs (from input range to resulting chunk), activations and swaps, reflections (generation n to n+1, tokens before and after), errors, cancellations and stale results.
- **Observations**: the current observation text, generation and size. A reflection opens a before-and-after text diff. An observer run opens its input range, its output, and its LLM call.

### Cache

Whether caching is working, what breaks it, and what that costs.

- **Call strip**: one stacked bar per call of input tokens: read from cache, written, uncached. Verdict glyphs on top: cold, hit, partial, miss, break.
- **Breaks by cause**: counts and lost tokens grouped by cause (observation swap, slot changed, tool list changed, injection changed, TTL expired, history edited). This shows which Cortex mechanism costs the most cache.
- **Cost view**: money per loop and per purpose (turn, observer, reflector, classifier, side calls), so "why is it expensive" has an answer.
- **Miss hints**: idle time against the retention window, and "this model never reported a cache read" when the provider isn't caching.
- A break opens the call inspector's Changes tab at the divergence.

### Gates

Every gate a tool call went through.

- **Funnel**: tool calls requested, then past permissions, then past Bash safety layers, then executed, then denied by the sandbox. Each stage filters the table below.
- **Decisions**: time, loop, tool, an argument summary, the deciding gate (Bash layer by name, permission hook, auto-approval, the user, the duplex broker, the sandbox), the outcome, and the wait for a person drawn as a small bar.
- **Asks**: permission asks with their lifecycle: opened, voiced, settled.

## Inspector panels

### Call

The core panel.

- **Header**: loop, purpose, model, timing (queued, first token, done), input and output tokens, cost, stop reason, cache verdict, and the sentence. Previous and next call in the loop with arrow keys.
- **Context bar** at full size with hover labels.
- **Changes**: the previous call's bar above this one, aligned, with the shared prefix bracketed and the divergence drawn as a rule. The first divergence is labeled with its cause and, when the position held a different part before, what it held ("was ephemeral, now history"). When the cache expired (idle past retention, nothing read) the sentence leads with that. Below, the message diff: messages compare by content, not by recording (pi re-stamps a timestamp), every row names its part, and a removed and an added message in the same part read as one edit with a line diff. This is how a cache break becomes obvious.
- **Prompt map**: the request in Cortex's prompt order, grouped into zones: system head (system prompt, tool declarations), slots, observations, history, ephemeral tail, current turn. Each zone says whether it is fixed, stable, or rebuilt each turn, and the cache breakpoints are drawn where the fixed and stable prefixes end. Each part opens to its messages; the tools row lists every declaration with an estimated size, largest first. The context bar fits to content when the request uses under a quarter of the window, with a toggle to the full window.
- **Response**: text, thinking, tool calls (each opening its tool call), usage.
- **Raw**: the provider payload as sent, as a collapsible JSON tree.

### Exchange, run, tool call, memory run, decision

Each opens with its sentence and its key numbers, then the steps or content beneath, then raw. A tool call shows its arguments, its result (with persisted or bookended size), the permission and safety path it went through, and the call that requested it.

### Loop

Opened from the header loop chip or a loop name in the overview strip: model, state, the context bar of the latest call, memory gauges, slots and their sizes, loaded skills, budget, and recent calls.

### Session

Opened from the header: process and Cortex version, topology, MCP servers and their tools, sub-agents, delivery queues and dead letters, pending asks, usage by purpose, and stream gaps.

## Motion

Motion explains change and nothing else. A call in flight pulses its glyph. A new exchange slides in. A context bar grows its segments when a call completes. Edges flash once when a handoff crosses. Everything honors reduced motion.

## Theme and voice

The Cortex brand: carbon surfaces with moss panels, bone type, acid used rarely for live and resolved states. DM Mono carries mechanism (numbers, ids, readouts, content, the context bar labels). DM Sans carries prose (sentences, descriptions, empty states). Labels speak like the brand's readout: `observer · running`, `context 31.2k / 60k`, `cache · 92% read`. A light theme may follow later with its own validated steps, not an inversion.

## The agent experience

- **Same data.** The MCP tools in architecture.md cover every view's data, including exchanges.
- **What I'm looking at.** The UI publishes its selection to the hub: the open entity, the time range, the active view and loop. `get_selection` returns it, so "look at the call I have open" works without copying ids.
- **Copy for agent.** Every inspector panel has a button that copies a short reference (`inspector:call/c19`) to paste into an agent chat.
- **Sized for context windows.** Tools return summaries and the sentences by default and expand content only on request.

## Design process

1. Real Cortex sessions are recorded with `CORTEX_INSPECT=record`: a duplex conversation with memory activation and reflection, sub-agent work, permission waits, and cache breaks. These are the development fixtures.
2. The shell, the Story, the overview strip and the call inspector are built first against those recordings, and a maintainer reviews them running before the remaining views are built.
3. The rest of the views follow, each checked against the fixtures at real volume.

## UI stack

| Concern | Choice |
|---|---|
| Framework | React with Vite |
| Routing | TanStack Router (typed routes, search-param state for time range and filters) |
| Server data | TanStack Query, invalidated by the `/live` feed |
| UI state | Zustand: selection, follow mode, panel layout, theme |
| Styling | Panda CSS, with the part palette and spacing as tokens |
| Motion | Motion, for state transitions and live pulses only. Respects reduced motion |
| Icons | Phosphor |
| Long lists | TanStack Virtual for message lists, exchanges and the console |
| Charts and timeline | Custom SVG (canvas if profiling demands it). Off-the-shelf chart libraries don't fit the context bar, the river or the timeline |
