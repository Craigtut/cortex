# Coding agents and the inspector

The inspector ships an MCP server, so a coding agent can read the same data you see in the browser: every LLM call's exact context, cache verdicts and their causes, observational memory, tool calls, and whatever you have selected in the UI. You point at something in the inspector, and the agent can look at it too.

## How it connects

`cortex-inspector mcp` is a stdio MCP server. Your coding tool starts it as a child process. It never listens on a port.

- **Hub running:** it reads the hub's HTTP API with a bearer token derived from `~/.cortex/inspector/key`. You get live sessions, the same analysis the web app shows, and your current UI selection.
- **No hub:** it opens the store (`~/.cortex/inspector/store.db`) read-only and folds sessions itself. Recorded and past sessions still answer; there's no selection.

It checks for a hub again every few seconds, so starting the hub after the agent works without restarting anything.

If you are upgrading from a hub that predates MCP bearer authentication, restart the hub after rebuilding. Current hubs pick up key rotation without a restart.

## Setup

From a clean checkout with dependencies installed, run `npm run build -w packages/cortex -w packages/cortex-inspector`. The Inspector CLI imports Cortex's built code at runtime. `npm run inspector` builds both packages and starts the hub.

### Claude Code

Once the packages are built, no manual registration is needed in this repository. The root [`.mcp.json`](../../.mcp.json) registers `cortex-inspector`, and Claude Code asks you to approve it the first time. Check it with `/mcp`.

In another project, add it at user scope with an absolute path:

```bash
claude mcp add --scope user --transport stdio cortex-inspector -- node /path/to/cortex/packages/cortex-inspector/dist/cli.js mcp
```

### Codex

Add it once to `~/.codex/config.toml`:

```bash
codex mcp add cortex-inspector -- node /path/to/cortex/packages/cortex-inspector/dist/cli.js mcp
```

That writes:

```toml
[mcp_servers.cortex-inspector]
command = "node"
args = ["/path/to/cortex/packages/cortex-inspector/dist/cli.js", "mcp"]
```

### Cortex Code

Create `.cortex/mcp.json` in this repository (the `.cortex/` folder is gitignored), or `~/.cortex/mcp.json` for every project:

```json
{
  "servers": {
    "cortex-inspector": {
      "command": "node",
      "args": ["/path/to/cortex/packages/cortex-inspector/dist/cli.js", "mcp"]
    }
  }
}
```

Cortex Code asks you to trust project MCP servers the first time.

### Any other MCP client

Run `node <repo>/packages/cortex-inspector/dist/cli.js mcp` over stdio. If you installed the package, use `cortex-inspector mcp`. Options: `--port <n>` if your hub isn't on 9737, and `--home <dir>` for a different inspector home.

## Using it

Select something in the inspector and ask the agent about it ("why did this call miss the cache?"). The agent calls `get_selection` and works from there.

**Copy for agent** in the inspector panel copies a reference you can paste into any agent's prompt:

```
Cortex Inspector: call c44 in session 1796516989030-3428. Look it up with the cortex-inspector MCP server: get_call {"sessionId":"1796516989030-3428","callId":"c44"}
```

Call ids like `c44` are numbered per session. Omit `sessionId` and the tools use the session open in the UI, then the attached session, then the newest session that made calls.

## Tools

| Tool | Returns |
|---|---|
| `get_selection` | What's open in the UI: session, view, loop filter, selected entity, and a summary of that entity |
| `list_sessions` | Live and recorded sessions, newest first |
| `get_session` | Loops (role, model, context against the window, memory), totals with cost by purpose (turns, observer, reflector, utility) and lifetime cost, grouped alerts, stream gaps |
| `list_exchanges` / `get_exchange` | Each user message and everything done to answer it: runs, calls, tools, handoffs |
| `list_calls` | LLM calls filtered by loop, purpose, cache verdict, or errors |
| `get_call` | One call's cache analysis and prompt map. `include` adds `messages`, `response`, `tools` or `payload` |
| `diff_calls` | What changed against the previous call of the same stream: edited messages with line diffs, plus added and removed messages |
| `get_message` | One request message in full |
| `get_tool` | A tool call's arguments, result, outcome, and permission and safety decisions |
| `get_memory` | A loop's observational memory state and per-turn context split |
| `list_memory_events` / `get_memory_event` | Observer and reflector runs, swaps, activations; observations written, or a reflection's diff |
| `list_alerts` | Cache breaks, errors, retries, blocks, gaps and instrumentation failures, grouped |
| `get_logs` | The app's log lines, filtered by level, loop or text |
| `list_decisions` | Permission rulings, Bash safety checks and sandbox denials in order, optionally only refusals |
| `get_state` | The state snapshots the app reported (budget, MCP, skills, duplex router, sub-agents, queues, usage). Without `domain`, what's available |
| `get_duplex_log` | The duplex session log with handoff edges: cause and effects, the run each entry started and its first call, where a delivery landed. `root` gives one entry's causal tree |
| `search` | Text across messages, responses, tool arguments and results, the duplex log, console lines and observations, with where each hit is |
| `get_blob` | Raw recorded content by hash |

Long text is clipped to 4,000 characters by default. Raise `maxChars` on the tools that take it.

## Security

The server runs as you, with the access you already have. Over HTTP the hub accepts the bearer only on `GET /api/*` requests without an `Origin` header, so a web page can't use it and it can't attach, detach or change the selection. See [security.md](security.md#mcp).
