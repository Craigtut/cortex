# Live MCP tool-list updates

> **STATUS: DESIGN, awaiting review.** Rewritten December 6, 2026 after tracing the tool path through Cortex, pi-agent-core and pi-ai, and checking how Anthropic, OpenAI, Claude Code and Codex handle tools that appear mid-session. Nothing here is built. Items marked **Verify** need a check before implementation; **Decide** needs an answer.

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

## Proposal: four tiers, chosen per model

### Receiving changes (all tiers)

The manager passes `listChanged: { tools: { onChanged } }` to each `Client` (the SDK opens the `subscriptions/listen` stream on 2026-07-28 and debounces). On a change it re-wraps that server's tools with the discovery naming and collision rules, re-fetches with `cacheMode: 'refresh'`, keeps the old list if the refresh fails (Claude Code and Codex both do), and fires tools-changed with the added and removed names. Per-server opt-out: `liveToolUpdates: false`. Consumer changes take the same path and apply immediately.

### Tier 1: native inline changes (cache kept)

Models in the first two table rows. Apply immediately through `agent.state.tools`; pi does the rest. Needs defect 1 fixed so a mid-turn change reaches the running turn.

### Tier 2: provider-native deferral (cache kept, pending verification)

Anthropic's tool search mechanism works on Sonnet 4.5, Haiku 4.5, Opus 4.5 and later, GA with no beta header: tools declared with `defer_loading: true` stay out of the cached prefix, and a tool result can return `tool_reference` blocks that load them. OpenAI's `tool_search` with `defer_loading` works on gpt-5.4 and later and injects loaded tools at the end of the context. This is how Claude Code keeps its tool list byte-stable for late MCP tools (changelog 2.1.267, 2.1.268).

That would cover the older Claude and GPT-5.4/5.5 models in the last row. Two gaps:

- **Verify:** that adding a new `defer_loading` tool to the top-level `tools` array really leaves the cached prefix intact (the docs say deferred tools are excluded from it, which is not quite the same as saying the array may change).
- **pi does not support it.** pi uses `defer_loading` only for its own placeholder, never for real tools, and the catalog does not flag `supportsToolSearch` on gpt-5.4/5.5 although OpenAI documents tool search for them. Tier 2 needs either an upstream pi change (a per-tool deferred flag rendered natively, and ToolSearch returning `tool_reference`) or a provider hook in Cortex. **Decide:** pursue upstream with pi, or skip Tier 2 for now and let these models use Tier 3.

### Tier 3: dispatcher fallback (cache kept, weaker schema enforcement)

For everything else (Google, Bedrock, OpenRouter, older GPT; older Claude until Tier 2 exists). This is the ephemeral-section idea:

- One `CallTool` dispatcher tool, always registered, so its declaration never changes. Arguments: `{ name, arguments }`.
- New tools are listed with their schemas in the volatile injections after the cache breakpoint: "These tools were added this session; call them through CallTool."
- `CallTool` runs the real tool through pi's `runToolCall`, which applies argument validation, `beforeToolCall` (permissions) and `afterToolCall`, so the dispatcher does not bypass the permission system. Tool events and the inspector report the real tool name.
- When the cache is lost anyway (`isCacheCold()`, a compaction swap, a prompt or slot change, a model switch), the pending tools move into `agent.state.tools` and drop out of the notice.
- Removed tools: the wrapper answers at once with "Tool x__y is no longer provided by server x", and the tool leaves the declared list at the next cache-lost point. No cache cost.

Costs: the provider does not enforce the schema on a dispatched call (Cortex still validates), and models tend to treat a listed set as complete. Pi's own codemode uses this pattern for MCP tools; mitsuhiko's earlier experiment reported the efficiency gains were not worth it, which matters less here because Tier 3 is a short-lived bridge, not the main path.

### Tier 4: none

`liveToolUpdates: false`, or `policy: 'immediate'` to apply changes at once and accept the cache miss.

### Deferred tools

Route newly discovered deferred names through the same mechanism instead of rewriting `_available_tools`: list them in the volatile notice until the next cache-lost point, then fold them into the slot (defect 3). With Tier 2, the slot could eventually be replaced by native deferral altogether.

## Consumer surface

```ts
interface AgentLoopConfig {
  toolChanges?: {
    /** 'cache-aware' (default) picks a tier per model; 'immediate' always applies at once. */
    policy?: 'cache-aware' | 'immediate';
  };
}
// McpStdioConfig / McpHttpConfig: liveToolUpdates?: boolean (default true)
```

## Build order

1. Defects 1 and 2, with tests.
2. Receiving `list_changed` in the manager (real-server test: the legacy fixture's `add_tool` already sends it).
3. Tier 1 end to end on a native model.
4. Tier 3: `CallTool` on `runToolCall`, the volatile notice, promotion at cache-lost points; deferred-name routing.
5. Tier 2, if decided, once pi supports it or Cortex has the hook.
6. Event-bridge and inspector labels: `mcp.tools.changed`, and the reason a pending batch was promoted.

## Sources

Code: `packages/cortex/src/agent-loop/tool-registry.ts`, `assembly.ts`, `pi-hooks.ts`; `@earendil-works/pi-agent-core` `agent-loop.js`; `@earendil-works/pi-ai` `utils/transcript.js`, `api/anthropic-messages.js`, `api/openai-responses-shared.js`, `providers/data/*.json`. Web: platform.claude.com docs on mid-conversation system messages, tool search and prompt caching; developers.openai.com guides on tool search, function calling and prompt caching; Claude Code MCP docs and CHANGELOG; openai/codex `top_level_tools.rs`, `incremental_tools.rs`; pi-mono codemode brief.
