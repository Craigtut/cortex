# Live MCP tool-list updates

> **STATUS: DESIGN, decided.** Rewritten December 6, 2026 after tracing the tool path through Cortex, pi-agent-core and pi-ai, and checking how Anthropic, OpenAI, Claude Code and Codex handle tools that appear mid-session. Nothing here is built.

## Goal

When an MCP server adds or removes tools mid-session (`notifications/tools/list_changed`), the model can use the new tools right away, and the prompt cache survives wherever the provider allows it. Consumer-initiated changes (`addTool`, `removeTool`, skill-loaded tools) also apply right away.

## How tools reach the model today

- **Cortex** keeps full definitions only in `agent.state.tools`. `ToolRegistry.refresh()` builds that list (`tool-registry.ts:171-223`) and `writeAgentTools` assigns it (`assembly.ts:228-230`). With deferred tools on, deferred tools are held back and only their names go in the `_available_tools` slot, a user message right after the system head (`assembly.ts:356-357`). ToolSearch loads a deferred tool by moving it into `agent.state.tools`; it uses no provider-native search.
- **pi-agent-core** diffs `agent.state.tools` against what the transcript has declared, before each request, and appends a system message with `toolsAdded` / `toolsRemoved` (`agent-loop.js:224-250`). Only tools in the current list execute; any other name gets a `Tool X not found` error result (`agent-loop.js:488-494`).
- **pi-ai** renders that system message per provider:

| Transport | Rendering | Cached prefix | Models (pi catalog) |
|-----------|-----------|---------------|---------------------|
| Anthropic, `inline-tools-2026-09-15` beta | `tool_addition` (by value) / `tool_removal` blocks at the end; top-level `tools` fixed | Kept | Opus 4.8, Opus 5, Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.x |
| OpenAI Responses "changes" | `additional_tools` items at the end; removals as text (the Codex pattern) | Kept | gpt-5.6, gpt-6.x (OpenAI, Codex, Copilot) |
| OpenAI Responses "additions" | Synthetic `tool_search_call` / `tool_search_output`; additions only | Kept for additions | Models flagged `supportsToolSearch` |
| OpenAI Completions "additions" | `{role:"system", tools}` message | Kept for additions | Kimi K3 |
| Everything else | Collapsed into the head; top-level `tools` changes | **Lost** | Sonnet 4.6, Sonnet 5, Opus 4.5-4.7, Haiku 4.5, GPT-5.0-5.5, Google, Bedrock, OpenRouter |

So on current frontier models, "append the change at the end right away" is already what happens. The work is receiving the change, and handling the models in the last row.

## Defects found along the way (fix first, independent of the design)

1. **Mid-run tool changes are dropped when deferred tools are off.** `syncActiveLoopTools` returns early unless deferred tools are on (`tool-registry.ts:158`), so a change during a turn waits for the next `prompt()`. With deferred tools on it is only picked up after a tool call finishes.
2. **The inline-tools beta can be silently dropped.** An explicit `anthropic-beta` header on the model or request replaces pi's automatic list (`anthropic-messages.js:946-963`), so tool changes quietly fall back to collapsing. Detect and warn, or merge the beta in.
3. **The `_available_tools` slot costs a near-full cache miss on every model** when its name list changes, because it sits right after the head.

## Decision: apply every change immediately, through pi

Decided December 6, 2026: **no model-specific workarounds.** Cortex does not detect the model and switch strategies. Every tool change, from an MCP server or a consumer, goes into `agent.state.tools` right away and pi renders it. On models with native tool changes (the first rows of the table) the cache is kept; on the rest it breaks, as it always has. If pi gains provider-native deferral upstream, Cortex gets it with no change. Rejected: a Cortex-side deferral hook for older Claude and GPT-5.4/5.5, and a `CallTool` dispatcher with an ephemeral tool list for collapsing transports.

## Proposal

### Receiving changes

The manager passes `listChanged: { tools: { onChanged } }` to each `Client` (the SDK opens the `subscriptions/listen` stream on 2026-07-28 and debounces). On a change it re-wraps that server's tools with the discovery naming and collision rules, re-fetches with `cacheMode: 'refresh'`, keeps the old list if the refresh fails (Claude Code and Codex both do), and fires tools-changed with the added and removed names. Per-server opt-out: `liveToolUpdates: false`.

### Applying changes

`ToolRegistry.refresh()` runs on every tools-changed event, and the change reaches the running turn (defect 1), so a tool added mid-turn is callable on the next request. Consumer `addTool` / `removeTool` and skill-loaded tools take the same path.

### Deferred tools

Two kinds of tool context, two owners:

- **pi owns the declared tool list** (`agent.state.tools`). Changes there go through pi, as above.
- **Cortex owns the `_available_tools` slot**: the names of deferred tools, a user message right after the head. pi does not know it exists, so Cortex has to author its own cache-friendly updates (defect 3).

Decided December 6, 2026: the slot follows the same pattern pi uses for declarations, append at the end while the cache is valid:

- While the cache is warm, a change does not touch the slot. Cortex adds a `tool_updates` view injection after the BP3 boundary (with the ephemeral and background-task injections, never in the transcript or the cached prefix): "New tools available (load with ToolSearch): `browser__page_click`, ...", and for removals "No longer available: ...". ToolSearch searches the full current pool, so a newly listed tool loads immediately.
- When the cache is lost anyway, Cortex folds the pending changes into the slot and drops the injection. Fold points: the cache has expired (`CompactionManager.isCacheCold()`), a compaction or observation swap rewrites history, another slot or the system prompt changes, or the model switches.
- This applies on every model; it is not a model-specific workaround. It covers live MCP updates, servers connecting mid-session, and consumer `addTool` / `removeTool` of deferred tools.
- A removed tool still listed in the slot until the fold is harmless: ToolSearch no longer finds it, and the injection says it is gone.

## Consumer surface

```ts
// McpStdioConfig / McpHttpConfig
liveToolUpdates?: boolean; // default true
```

## Build order

1. Defects 1 and 2, with tests.
2. Receiving `list_changed` in the manager (real-server test: the legacy fixture's `add_tool` already sends it), applied immediately end to end.
3. Event-bridge and inspector label: `mcp.tools.changed` (server, added, removed), so a cache break caused by a tool change is attributed.
4. Defect 3: the `tool_updates` injection for the `_available_tools` slot, folded at cache-lost points, with the inspector labeling the fold.

## Sources

Code: `packages/cortex/src/agent-loop/tool-registry.ts`, `assembly.ts`, `pi-hooks.ts`; `@earendil-works/pi-agent-core` `agent-loop.js`; `@earendil-works/pi-ai` `utils/transcript.js`, `api/anthropic-messages.js`, `api/openai-responses-shared.js`, `providers/data/*.json`. Web: platform.claude.com docs on mid-conversation system messages, tool search and prompt caching; developers.openai.com guides on tool search, function calling and prompt caching; Claude Code MCP docs and CHANGELOG; openai/codex `top_level_tools.rs`, `incremental_tools.rs`; pi-mono codemode brief.
