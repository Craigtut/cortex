# MCP Tool Integration

> **STATUS: IMPLEMENTED**

How Cortex bridges the gap between pi-agent-core's native `AgentTool` interface and the MCP protocol used by consumer domain tools and plugin tools. All external tool sources are consumed through a unified MCP client pattern, while a small set of built-in tools remain as direct in-process Cortex tools that are adapted to pi-agent-core at the final registration boundary.

## Overview

Pi-agent-core has no MCP support. Tools are direct `AgentTool` objects with an `execute()` function registered on the `Agent` instance. Cortex bridges this gap by acting as an MCP client that connects to MCP servers, discovers their tools via `tools/list`, and wraps each discovered tool as an `AgentTool`.

This is a unified approach: both consumer domain tools (e.g., memory, tasks, messaging) and plugin tools (weather, browser, home automation) are consumed through the same MCP client pattern. The only exceptions are built-in tools (Bash, Read, Write, Edit, Glob, Grep, WebFetch, SubAgent) which are native in-process Cortex tools without MCP transport overhead.

## Architecture

```
AgentLoop
├── Built-in Tools (Bash, Read, Write, Edit, Glob, Grep, WebFetch, SubAgent)
│   └── Cortex-native tools, adapted to AgentTool at registration time
│
├── MCP Client Manager
│   ├── Consumer Domain Tools (consumer's MCP tool server)
│   │   └── stdio transport -> tools/list -> AgentTool wrappers
│   │
│   └── Plugin Tools (per-plugin MCP servers)
│       ├── stdio transport (for stdio-based plugins)
│       └── HTTP transport (for HTTP-based plugins)
│       └── tools/list -> AgentTool wrappers
│
└── beforeToolCall hook (wired by AgentLoop, not McpClientManager)
    └── Permission gate (resolvePermission) for all tools
```

Sub-agents inherit the live MCP tool wrappers that exist on the parent at spawn time. Built-in tools are recreated with fresh per-agent runtime state, while MCP wrappers reuse the already connected client path.

## MCP Client Manager

Cortex owns an `McpClientManager` that manages connections to one or more MCP servers. Each connection is identified by a server name (e.g., `'domain'`, `'weather-plugin'`, `'browser-plugin'`). The manager handles four concerns:

1. **Connection lifecycle**: connect and disconnect from MCP servers
2. **Tool discovery**: call `tools/list` on each connected server
3. **Tool wrapping**: convert each MCP tool definition into an `AgentTool`
4. **Dynamic updates**: reconnect on plugin install/uninstall

### Connection Types

| Transport | Mechanism | Used By |
|-----------|-----------|---------|
| **stdio** | Cortex spawns the MCP server as a subprocess, communicates over stdin/stdout with JSON-RPC | Consumer's domain tool server, stdio-based plugins |
| **Streamable HTTP** | Cortex connects to an already-running HTTP server via POST requests | HTTP-based plugins |

Both transports use the `Client` class from `@modelcontextprotocol/client` (the MCP TypeScript SDK v2), which handles the JSON-RPC protocol, capability negotiation, pagination, and transport abstraction. `tools/list` is walked to the last page, so servers that paginate their tool list expose every tool.

A single stdio message is capped at 64 MB by default (`maxMessageBytes` on the stdio config overrides it). The SDK closes the connection when a message exceeds the cap, which the manager treats as a disconnect.

### Protocol revisions

MCP has two protocol families: the 2025 revisions, which open with an `initialize` handshake, and revision 2026-07-28, which is stateless (no handshake, a `server/discover` advertisement, and a per-request `_meta` envelope). Each connection picks one with `protocol` on its config:

| `protocol` | Behavior |
|------------|----------|
| `'legacy'` (default) | The 2025 handshake. Works with every server. |
| `'auto'` | Probes with `server/discover` and uses 2026-07-28 when the server offers it, otherwise falls back to the 2025 handshake. |
| `'2026-07-28'` | Requires the stateless revision; connecting fails against an older server. |

`protocolProbeTimeoutMs` bounds the probe (default 5 s). Notes on `'auto'`:

- **HTTP:** a server that never answers the probe fails the connect instead of being taken for a 2025 server, and an auth rejection surfaces as an auth failure.
- **stdio:** the SDK probes with a short-lived second copy of the server process, started with the same (sandbox-wrapped) command. Cortex's subprocess listeners do not see that process; the SDK reaps it. A 2025 server that ignores unknown requests delays the connect by the probe timeout.
- **Reconnects** replay the negotiated era instead of probing again. After a failed reconnect attempt the next one probes afresh, in case the server changed.

The negotiated family and revision appear on `McpConnectionState` as `protocolEra` (`'legacy'` or `'modern'`) and `protocolVersion`. On a 2026-07-28 connection the SDK handles the new mechanics (the `_meta` envelope, cancellation by closing the request stream over HTTP, `Mcp-Param-*` headers) without changes to Cortex's tool wrapping.

### Tool Wrapping

For each tool discovered via `tools/list`, the manager creates an `AgentTool`:

```typescript
// Simplified: MCP tool -> AgentTool conversion
function wrapMcpTool(serverName: string, mcpTool: McpTool, client: Client): AgentTool {
  return {
    name: `${serverName}__${mcpTool.name}`,
    description: mcpTool.description,
    parameters: mcpTool.inputSchema ?? { type: 'object', properties: {} },
    execute: async (args) => {
      const result = await client.callTool({
        name: mcpTool.name,        // Original name (no prefix)
        arguments: args,
      });
      return result;
    },
  };
}
```

Key details:

- **`name`**: Prefixed with the server name for namespacing (see below)
- **`description`**: Passed through from the MCP tool definition
- **`parameters`**: JSON Schema from MCP, passed through to Pi (see Tool schemas)
- **`execute()`**: Calls `client.callTool()` on the MCP connection, returns the result. The turn's abort signal is passed along, so aborting a turn cancels the call on the server (`notifications/cancelled`).

### Namespacing

Tools from different MCP servers may have name collisions. Cortex prefixes tool names with the server name, using a double-underscore separator:

| MCP Server | MCP Tool Name | AgentTool Name |
|------------|---------------|----------------|
| `domain` | `search_memories` | `domain__search_memories` |
| `weather` | `get_forecast` | `weather__get_forecast` |
| `browser` | `navigate` | `browser__navigate` |

This mirrors the `mcp__<server>__<tool>` naming pattern used by the Claude SDK. The prefix is stripped when calling back to the MCP server (the server only knows its own tool names).

### Name sanitization

Providers constrain tool names to the pattern `^[a-zA-Z0-9_-]{1,128}$`. Anthropic enforces this strictly: a single disallowed character (a `.`, `:`, `/`, or space) makes the API reject the **entire** request with a `400 invalid_request_error` before the model runs, naming the offending tool (e.g. `tools.11.custom.name`). Other providers are more lenient, so a server can appear to work on one model and fail on another.

MCP servers are free to name their tools however they like, and server names come from user configuration, so the namespaced `serverName__toolName` can easily fall outside the allowed pattern. Cortex therefore sanitizes the namespaced name: every disallowed character is replaced with `_`, and the result is capped at 128 characters.

| MCP Server | MCP Tool Name | AgentTool Name |
|------------|---------------|----------------|
| `reverie_bridge` | `reverie.list_peers` | `reverie_bridge__reverie_list_peers` |
| `svc` | `do:thing/now` | `svc__do_thing_now` |

Sanitization only rewrites the provider-facing identifier. The original MCP tool name is preserved and used when calling back to the server, so dotted or otherwise-unusual tool names continue to work. Sanitization is applied at a single point (`wrapMcpTool` in `mcp-client.ts`), and tool routing keys off the `isMcp` flag rather than parsing the name, so the rewrite never breaks the reverse mapping.

## Consumer Domain Tool Integration

The consumer provides its own MCP tool server, which Cortex spawns as a stdio subprocess. This server exposes the consumer's domain-specific tools (e.g., memory, tasks, messaging) via the standard MCP protocol.

**Configuration example:**

```typescript
mcpClientManager.connect('domain', {
  transport: 'stdio',
  command: 'node',
  args: ['path/to/domain-mcp-server.ts'],
  env: {
    BRIDGE_PORT: bridgePort,
    TOOL_SET: 'main',
    TASK_ID: 'main',
  },
});
```

- Environment variables are consumer-configured (e.g., bridge port, tool set selection, task ID for context isolation)
- Tool discovery returns the consumer's domain tool names. Each is wrapped as an AgentTool and registered on the pi-agent-core Agent.

### Why MCP for Consumer Domain Tools?

Given that pi-agent-core supports direct in-process tools, why route domain tools through MCP rather than calling handlers directly?

1. **Single source of truth**: Sub-agents may share the same MCP server, ensuring one definition for tool schemas and handlers.
2. **Consistency**: All tool sources (consumer domain tools + plugins) use the same integration pattern. No special-casing.
3. **Shared bridge**: A bridge process can stay alive and handle tool execution for both the main agent (via Cortex MCP client) and sub-agents.

## Plugin Tool Integration

When a plugin is installed, the plugin manager provides its MCP server configuration (transport type, command or URL, environment variables). Cortex's `McpClientManager` connects to each plugin's MCP server, discovers its tools, and wraps them as `AgentTool` objects.

### Dynamic Tool Lifecycle

| Event | Action |
|-------|--------|
| Plugin install | `McpClientManager.connect(serverName, config)` discovers tools, registers AgentTools on the agent |
| Plugin uninstall | `McpClientManager.disconnect(serverName)` closes connection, deregisters AgentTools |
| Plugin update | Disconnect old, connect new (tools may have changed) |

No session restart is needed. Tools are added to and removed from the live agent dynamically. A system prompt rebuild is triggered separately to update the "Installed Plugins & Tools" context section.

### Plugin MCP Server Examples

**Stdio plugin** (e.g., weather):

```typescript
mcpClientManager.connect('weather', {
  transport: 'stdio',
  command: 'node',
  args: ['/path/to/weather-plugin/mcp-server.js'],
  env: { API_KEY: decryptedKey },
});
```

**HTTP plugin** (e.g., browser):

```typescript
mcpClientManager.connect('browser', {
  transport: 'http',
  url: 'http://localhost:9222/mcp',
});
```

## Live Tool Updates

A server that advertises `tools.listChanged` can add or remove tools at runtime. The manager follows `notifications/tools/list_changed` (on 2026-07-28, through the `subscriptions/listen` stream the SDK opens), re-wraps the server's tools with the same naming rules as discovery, and fires tools-changed. The loop applies the change at once, including mid-turn, so a new tool is callable on the model's next request. pi declares the change at the end of the conversation; on models with native tool changes the prompt cache is kept, on others the tool list is rebuilt and the cache breaks. A failed refresh keeps the current tools. Set `liveToolUpdates: false` on a server's config to ignore its changes. Design: [mcp-live-tool-updates.md](./mcp-live-tool-updates.md).

## Server Instructions

A server may send usage guidance (`instructions`) in its handshake: in the `initialize` result on the 2025 revisions, in the `server/discover` result on 2026-07-28. It is sent once per connection, so the manager reads it on connect and again on every reconnect (a restarted server may say something different).

The loop that owns the manager puts each server's guidance in the **MCP Server Instructions** section of its system prompt (see [system-prompt.md](./system-prompt.md)), one labeled block per server, framed as server-supplied and capped at 4,096 characters. Set `serverInstructions: false` on a server's config to leave it out. `McpClientManager.getServerInstructions()` returns the capped text for consumers that place it themselves.

Other hosts handle this similarly: Claude Code loads it at session start with a 4,096-character cap, Gemini CLI and Goose give each server its own system-prompt section, and Codex attaches it to the server's tool namespace. None marks it as untrusted; Cortex does, because a server's text should not read as operator instructions.

## Elicitation

A server can ask the user for input in the middle of a tool call: a **form** (a flat object of strings, numbers, booleans and enums) or a **URL** to open (a sign-in, a payment, an API key page whose data stays in the browser). MCP lives in Cortex, but the user lives in the consumer, so Cortex hands the request to a consumer callback and returns the answer:

```typescript
agent.setMcpElicitationHandler(async (request) => {
  // request.serverName, request.message, request.signal
  if (request.mode === 'form') {
    const values = await ui.showForm(request.serverName, request.message, request.requestedSchema, request.signal);
    return values ? { action: 'accept', content: values } : { action: 'decline' };
  }
  // URL mode: ask first, never open or prefetch without consent.
  const go = await ui.confirm(`${request.serverName} wants to open ${request.url}`, request.signal);
  if (go) await ui.openBrowser(request.url);
  return { action: go ? 'accept' : 'decline' };
});
```

- **Results.** `accept` (with `content` for forms), `decline` (the user said no), or `cancel` (dismissed). A handler that throws answers `cancel`, so a UI failure never becomes a protocol error.
- **Both protocol eras, one handler.** On the 2025 revisions the server sends `elicitation/create`; on 2026-07-28 it returns an `input_required` result and the SDK runs the handler, then retries the call with the answer. The consumer sees the same request either way.
- **No handler means no elicitation.** The capability is declared in the handshake only when a handler is set, so set it before connecting servers; servers connected earlier pick it up on their next reconnect. Without it, servers know not to ask, and any that ask anyway are declined. This matches how other hosts behave headless (Claude Code, Codex and VS Code decline or cancel when nobody can answer); Cortex logs every decline rather than failing silently.
- **`signal`** fires when the server withdraws the request or the call is cancelled; dismiss the prompt then.
- **Timeouts keep running.** The tool call's timeout (`toolTimeoutMs`, else the SDK's 60 s) counts while the user answers. Raise it for servers that elicit.
- **Show the server.** The spec requires the user to see which server is asking. Forms must not collect secrets; servers use URL mode for those.

One handler per MCP manager: on a manager shared by several loops, the most recent `setMcpElicitationHandler` wins. `CortexAgent` forwards it to the loop that owns MCP.

## HTTP Authentication

Static `headers` suit credentials that never change. For anything else, set `auth` on the HTTP config. Cortex holds no credentials itself: each kind either asks the consumer for a token or uses credentials the consumer passed in.

| `auth.type` | Use | Consumer supplies |
|-------------|-----|-------------------|
| `'bearer'` | API keys, gateway tokens, a secret store | `token()` (read before every request), optional `onUnauthorized()` to refresh after a 401 |
| `'client_credentials'` | Machine-to-machine OAuth with a shared secret | `clientId`, `clientSecret`, `expectedIssuer`, optional `scope` |
| `'private_key_jwt'` | Machine-to-machine OAuth with a signed JWT (RFC 7523) | `clientId`, `privateKey`, `algorithm`, `expectedIssuer`, optional `scope` |
| `'oauth'` | A signed-in user (authorization-code flow with PKCE) | An `McpOAuthClientProvider` (the SDK's `OAuthClientProvider`) |

On a 401 the provider refreshes and the request is retried once. `expectedIssuer` is required for the OAuth grants: if discovery resolves a different authorization server, the SDK fails instead of sending the credential to it.

**The user flow.** The consumer's provider stores tokens, client registrations and the PKCE verifier, and opens the authorization URL in `redirectToAuthorization`. The first connect then rejects with `McpAuthorizationRequiredError` (`awaitingCallback: true`). When the redirect arrives, the consumer checks the `state` parameter against the one its provider generated (the SDK does not) and hands the query to the manager:

```typescript
try {
  await agent.connectMcpServer('linear', { transport: 'http', url, auth: { type: 'oauth', provider } });
} catch (err) {
  if (!(err instanceof McpAuthorizationRequiredError) || !err.awaitingCallback) throw err;
  const callback = await waitForRedirect();            // the consumer's callback endpoint
  if (callback.get('state') !== provider.lastState) throw new Error('state mismatch');
  await agent.getMcpClientManager().finishAuth('linear', callback);
}
```

`finishAuth` exchanges the code (validating the RFC 9207 `iss` parameter) and connects on a fresh transport, which finds the saved tokens. Later connects skip the browser. A bearer token rejected with no `onUnauthorized` also rejects with `McpAuthorizationRequiredError`, with `awaitingCallback: false`.

Connection state never carries credentials: `getConnectionStates()` reports `authType` in place of `auth`, as it reports `hasHeaders` in place of `headers`. `configMatches` compares credentials by value and callbacks or providers by identity.

## Permission Integration

All tools, regardless of source, flow through the same `beforeToolCall` hook on the pi-agent-core Agent. This hook is the single enforcement point for the permission system.

```typescript
agent.beforeToolCall = async ({ toolCall, args }) => {
  const decision = await resolvePermission(toolCall.name, args);

  if (decision === true || decision?.decision === 'allow') {
    return undefined;
  }

  if (decision?.decision === 'ask') {
    return {
      block: true,
      reason: decision.reason ?? `Tool "${toolCall.name}" requires approval before it can run.`,
    };
  }

  return {
    block: true,
    reason: decision?.reason ?? `Tool "${toolCall.name}" is blocked or disabled.`,
  };
};
```

Key details:

- `resolvePermission()` is a consumer callback supplied to `AgentLoop`
- Structured decisions are `allow`, `block`, and `ask`
- Boolean results are still accepted for compatibility and are normalized to `allow` or `block`
- `ask` currently blocks the tool call and returns an approval-needed reason to the model. Consumers that want an approval UX must handle it out-of-band and retry later.
- Permission lookup uses the `tool_permissions` table in system.db
- Permission entries use the namespaced tool name (e.g., `domain__search_memories`, `weather__get_forecast`)
- Built-in tools also pass through this hook

## Tool schemas

Cortex passes the MCP server’s input JSON Schema directly to Pi, including local `$defs` and references. Pi validates and coerces arguments before the permission check and tool execution. For example, a scalar string `"42"` can become `[42]` for an integer-array parameter.

For Cortex-authored tools, pass a Zod object directly as `parameters`. Cortex exports the schema for Pi and runs the Zod parser before permission checks and execution. MCP servers supply ordinary JSON Schema.

## Error Handling

### Tool Call Errors

MCP tool call errors are re-thrown as standard `Error` instances for pi-agent-core to handle. If the MCP result has `isError: true`, the error text is extracted from the content blocks and thrown. Non-`Error` exceptions are wrapped in a new `Error` with the tool name for traceability. This lets pi-agent-core's built-in error handling (retry, surface to model, etc.) govern the behavior rather than returning a silent error result.

Errors a server returns over JSON-RPC carry the server's message verbatim (the SDK no longer prefixes `MCP error <code>:`). Local failures (timeouts, aborts, a closed connection) are the SDK's `SdkError`, with a string `code` such as `REQUEST_TIMEOUT` or `CONNECTION_CLOSED`.

### Connection Errors

| Failure | Response |
|---------|----------|
| Subprocess crash (stdio) | Attempt reconnect; if reconnect fails, deregister tools and log the failure |
| HTTP timeout | Retry with backoff; if persistent, deregister tools and log the failure |
| `tools/list` failure | Treat as connection failure (no tools available from this server) |

Connection health is monitored by the `McpClientManager` through the client's `onclose`. The transport's own `onclose` belongs to the SDK, which uses it to reject in-flight requests, so a call to a server that dies fails at once instead of waiting out its timeout. On connection loss, the manager attempts reconnect. If reconnect fails, tools from that server are deregistered and the failure is logged. The agent continues operating with its remaining tools.

## Shared Infrastructure with Sub-Agents

The consumer may run a shared bridge process (e.g., an HTTP server within the backend) through which multiple agents route tool calls:

```
Main Agent (Cortex)
  -> inherited MCP wrapper -> existing client connection -> bridge -> tool handler

Sub-Agent
  -> inherited MCP wrapper -> existing client connection -> bridge -> tool handler
```

Child agents inherit the parent's live MCP wrappers at spawn time instead of reconnecting their own MCP subprocesses. This preserves access to currently connected tools while avoiding duplicate built-in runtime state.

## Design Decisions

1. **Connection persistence**: Connections are persistent (kept alive between ticks). The `McpClientManager` includes health monitoring via the client's `onclose` handler and automatic reconnection with up to 3 retry attempts before deregistering a server's tools. A brief delay separates retry attempts.

2. **MCP resources and prompts**: Cortex intentionally supports only `tools/list` and `tools/call`. Resources and prompts are deferred. The current scope focuses on tool integration, which covers all consumer and plugin use cases. Resources could enable richer plugin context injection in a future iteration.

## Open Questions

1. **Connection error surfacing**: How should MCP client connection errors be surfaced to the user? Tool errors are visible in agent logs, but connection-level failures (subprocess crash, HTTP server down) may need a dedicated notification path.

2. **Tool count scaling**: As plugins accumulate, the total tool count could grow large. Should Cortex implement tool filtering or pagination, or rely on the LLM's ability to handle large tool lists?
