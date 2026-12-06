# Live MCP tool-list updates

> **STATUS: DESIGN, awaiting review.** Nothing here is built. Decisions marked **Decide** need an answer before implementation.

## The problem

Today Cortex learns a server's tools only on connect and reconnect. A server that adds or removes tools at runtime (a browser server that exposes page tools once a page is open, a plugin host that installs a plugin, a server that unlocks tools after sign-in) goes unnoticed until the connection drops.

MCP has a signal for this: a server that advertises `tools.listChanged` sends `notifications/tools/list_changed`, and the client re-reads `tools/list`. On protocol 2026-07-28 that notification only arrives on a `subscriptions/listen` stream the client opens. The v2 SDK's `listChanged` client option handles both eras: it opens the stream when needed, debounces, and re-fetches the list.

Receiving the change is easy. The hard part is **when the model should see it**, because a tool-list change can cost a prompt-cache miss.

## How a tool change reaches the model today

`ToolRegistry.refresh()` writes the adapted tool list to `agent.state.tools`. Before each request pi compares that list with what the transcript has declared and appends a system message carrying `toolsAdded` / `toolsRemoved`. What the provider sees depends on the transport:

| Transport | How the change is sent | Cached prefix |
|-----------|------------------------|---------------|
| Anthropic with `supportsMidConvoSystemMessages` + `supportsMidConvoToolChanges` (inline-tools beta), and at least one tool in the head | `tool_addition` / `tool_removal` blocks at the end of the conversation; the top-level tool list never changes | **Kept** |
| OpenAI Responses with `supportsMidConvoSystemMessages` + `supportsAdditionalTools` | An `additional_tools` item at the end; removals announced as text | **Kept** |
| OpenAI Responses with tool search only | Synthetic `tool_search` items; additions only | Kept for additions; removals cannot be expressed |
| Everything else | pi collapses all system messages into the head, so the top-level tool list changes | **Lost** (one full cache write) |

With deferred tools on, MCP tools are listed by name in the `_available_tools` slot instead. That slot sits in the slot region near the front of the context, so changing it also costs a miss on every transport, before the model has even loaded the tool.

So today a tool change is applied immediately and its cost is either nothing or a full cache miss, depending on the model. That was acceptable when changes happened only on connect. With live updates a chatty server could break the cache every few turns.

## Proposal

### 1. Receive changes (manager, no policy)

- Pass `listChanged: { tools: { onChanged } }` to each `Client`. On a change, re-wrap that server's tools with the same naming and collision rules as discovery, replace `connection.tools`, and fire the existing tools-changed listeners with the server name and the added/removed names.
- Re-fetch with `cacheMode: 'refresh'` so a 2026-era response cache cannot serve a stale list.
- Per-server opt-out: `liveToolUpdates: false` on the config.
- Executability updates at once: a tool the server removed is gone from `getTools()` immediately, because calling it would fail on the server anyway.

### 2. Decide when the model sees it (loop, cache-aware)

A new `ToolChangeScheduler` in the loop sits between the manager's tools-changed event and `ToolRegistry.refresh()`. It classifies the active model's transport (the table above, from `model.api` and `model.compat`):

- **Cache-preserving transport:** apply immediately. Nothing to optimize.
- **Collapsing transport:** hold the change and apply it at the next point where the cache is lost anyway:
  - the cache has expired (`CompactionManager.isCacheCold()`, which already drives microcompaction),
  - a compaction or observation swap is about to rewrite the history prefix,
  - the system prompt or a slot is changing anyway (a consumer `setSlot`, an MCP Server Instructions change),
  - a model switch,
  - or a hold limit passes (**Decide**: default 10 minutes, or no limit).

  Held changes are batched, so ten notifications cost at most one miss.

### 3. Removals while held

A removed tool stays declared to the model until the batch applies, but its wrapper answers at once with an error result: `Tool "x__y" is no longer provided by server "x".` The model adapts in one step, no cache is lost, and it never sees a tool vanish mid-thought. On a cache-preserving transport the removal applies immediately, as in step 2.

### 4. Additions while held: telling the model

A held addition is not callable: pi only executes tools in `agent.state.tools`, and adding it there is exactly the cache miss being avoided. Options:

- **A. Silent.** The model gets the tool at the next cold boundary. Cheapest; the model may miss a tool it needed now.
- **B. Volatile notice.** A short line in the volatile injections after the cache breakpoint (where background task state already goes): `Server "browser" added tools: page_click, page_type. They become callable when the tool list next refreshes; call ToolSearch with a name to load one now.` No cache cost. The model can choose to pay the miss when it actually needs the tool, through ToolSearch, which already loads tools on demand (and already costs a miss on collapsing transports).
- **C. Apply immediately when the server is the one being worked with.** Heuristic, hard to get right.

Recommendation: **B**. It needs ToolSearch to be registered, which today it is only when deferred tools are on. **Decide**: register ToolSearch whenever additions are held, or fall back to A when deferred tools are off.

### 5. Deferred tools

With deferred tools on, the `_available_tools` slot is updated by the same scheduler: held with the batch on collapsing transports. On cache-preserving transports the slot change still costs a miss, since it is in the slot region. **Decide**: move newly added deferred names to the volatile notice until the next cold boundary on every transport, so the slot only changes when the cache is lost anyway. This would make deferred tools cheaper for connect-time changes too.

### 6. Observability

- Event-bridge events: `mcp.tools.changed` (server, added, removed, applied or held) and `tools.batch.applied` (reason: cache-cold, compaction, prompt-change, model-switch, hold-limit, tool-search).
- The inspector already attributes cache breaks; add "tool batch applied" as a cause so a deliberate miss is labeled.

## Consumer surface

```ts
interface AgentLoopConfig {
  toolChanges?: {
    /** 'cache-aware' (default) holds changes on transports that would lose the cache; 'immediate' applies them at once. */
    policy?: 'cache-aware' | 'immediate';
    /** Longest a change may be held, ms. */
    maxHoldMs?: number;
    /** Tell the model about held additions in a volatile notice. Default true. */
    announceHeld?: boolean;
  };
}
```

The policy applies to every tool-set change, not only MCP: consumer `addTool` / `removeTool` and skill-loaded tools go through the same scheduler. **Decide**: whether consumer-initiated changes should bypass the hold (a consumer adding a tool probably wants it usable now).

## Tests

- Manager: a real server that adds a tool and sends `list_changed` (the legacy fixture's `add_tool` already does this) over both eras; tools re-wrapped, listeners told what changed; opt-out honored.
- Scheduler: transport classification from compat flags; hold, batch and each flush trigger; removed-tool error result; volatile notice text; `immediate` policy.
- End to end with the inspector's cache attribution: N changes on a collapsing transport produce at most one cache break, labeled with its reason.

## Not in scope

`prompts/list_changed` and `resources/list_changed` (Cortex does not use prompts or resources), and MCP skills (see `docs/open-work.md`).
