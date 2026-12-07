# MCP SDK v2 migration plan

> **STATUS: IMPLEMENTED** (December 6, 2026), including [live tool-list updates](./mcp-live-tool-updates.md). The sections below retain the original migration plan; see [Build order](#build-order) for what shipped and what remains open.

Cortex's MCP client is built on `@modelcontextprotocol/sdk` (declared `^1.27.1`, installed 1.29.0). That package is now the SDK's **v1.x maintenance line**. It implements the MCP spec up to 2025-11-25 and will not get the 2026-07-28 revision. The stable line is **v2**, published as separate packages; the client is `@modelcontextprotocol/client` (2.4.0 at review time). v1.x gets bug and security fixes for at least six months after v2's release on 2026-07-27, so until **late January 2027** at the earliest.

The migration itself is small. Only one source file imports the SDK, and no SDK type crosses Cortex's public API. Most of the value is in what v2 makes possible afterwards, plus two existing bugs that this review found.

Sources: [v1.x README](https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.x/README.md), [upgrade guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2), [2026-07-28 guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28), [protocol versions](https://ts.sdk.modelcontextprotocol.io/v2/protocol-versions).

## Current footprint

| Location | SDK use |
| --- | --- |
| `packages/cortex/src/mcp-client.ts` | `Client`, `StdioClientTransport`, `StreamableHTTPClientTransport`, `Transport` (type, used only for a cast). Calls `connect`, `listTools`, `callTool`, `close`, `transport.pid`, `transport.onclose`. |
| `packages/cortex/tests/unit/mcp-client.test.ts` | `vi.mock` of the four v1 module paths; asserts the v1 `callTool(params, schema, options)` call shape. |
| `packages/cortex/tests/unit/sandbox/mxc-real-host.integration.test.ts` | Builds a stdio fixture server from the v1 **server** modules (`sdk/server/index.js`, `server/stdio.js`, `types.js`). |
| `packages/cortex/src/types.ts` | A comment only. `McpStdioConfig`, `McpHttpConfig`, `McpToolCallProgress` and friends are Cortex-owned types. |
| `packages/cortex-inspector` | Since `3e84f47`, the inspector's stdio MCP server on `@modelcontextprotocol/server` 2.4. Already v2. |

Cortex Code does not import the SDK. Its `mcp.json` loader only produces stdio configs.

## What we verified

A throwaway spike connected the real v2 client (2.4.0) to a server built with the v1 server SDK, run as a stdio subprocess, using the same calls `mcp-client.ts` makes. It typechecked under the repo's strict `tsconfig.base.json` and produced:

| Check | Result on v2 |
| --- | --- |
| Connect to a 2025-era server over stdio | Works, legacy era, `transport.pid` still available |
| `listTools()` | Works |
| `callTool(params, { timeout, resetTimeoutOnProgress, onprogress })` | Works; progress events delivered |
| `isError: true` tool result | Still resolves as a result (not a rejection) |
| Server-side throw | Rejects with `ProtocolError`, message verbatim (no `MCP error -32603:` prefix) |
| `structuredContent` with an `outputSchema` | Passed through and validated |
| `AbortSignal` in call options | Rejects promptly with `SdkError(REQUEST_TIMEOUT)` carrying the abort reason |
| `versionNegotiation: 'auto'` against the 2025 server | Fell back to legacy cleanly, about 280 ms total |

## Existing bugs to fix first (independent of the migration)

1. **A server crash leaves in-flight tool calls hanging until timeout.** `connect()` and `attemptReconnect()` assign `transport.onclose` *after* `client.connect()`. The SDK installs its own `transport.onclose` during `connect()` (chaining any handler set before it), and that handler is what rejects pending requests. Overwriting it means a dead server's pending calls wait out the request timeout (60 s by default, or `toolTimeoutMs`). Reproduced on the installed v1 and on v2 by killing the server mid-call:

   | Wiring | v1 1.29 | v2 2.4 |
   | --- | --- | --- |
   | `transport.onclose = …` after connect (current) | rejected after 4002 ms: `Request timed out` | rejected after 4001 ms |
   | `client.onclose = …` | rejected after 54 ms: `Connection closed` | rejected after 53 ms |

   Fix: set `client.onclose` instead. The reconnect logic is unchanged; the SDK also resets its own state correctly.

2. **Aborting a turn does not cancel MCP tool calls.** The MCP wrapper's `execute` ignores the `ToolExecuteContext` it receives, so `context.signal` never reaches `callTool`. The server keeps working on a call nobody is waiting for. Fix: pass `signal` in the call options (the SDK sends `notifications/cancelled`). Works the same on v1 and v2.

Both are small, testable and worth landing on v1 before the swap, so the migration diff stays mechanical.

## Phase 1: the swap

**Dependencies (`packages/cortex/package.json`)**
- Replace `@modelcontextprotocol/sdk` with `@modelcontextprotocol/client` (pin a 2.x minor).
- Raise the `zod` floor from `^4.0.0` to `^4.2.0`, which v2 requires. The lockfile already resolves 4.4.3.
- Keep `@modelcontextprotocol/sdk` as a **devDependency** for the legacy fixture server in the integration test (see Phase 2). Add `@modelcontextprotocol/server` as a devDependency for a 2026-era fixture.
- Side benefit: v1 is one package containing both client and server, so every Cortex consumer installs Express, Hono, `cors`, `express-rate-limit` and `raw-body` today. The v2 client depends on `cross-spawn`, `eventsource`, `eventsource-parser`, `jose`, `pkce-challenge`, `zod` and `@modelcontextprotocol/core`. Nothing in Cortex's `src` imports those server packages directly.

**`mcp-client.ts`**
- Imports: `Client` and `StreamableHTTPClientTransport` from `@modelcontextprotocol/client`; `StdioClientTransport` from `@modelcontextprotocol/client/stdio`. Drop the `Transport` import and the `transport as Transport` casts.
- `callTool` lost its result-schema parameter: change `callTool(params, undefined, callOptions)` to `callTool(params, callOptions)`, and type the options as `CallToolRequestOptions`.
- `structuredContent` is now typed `unknown` and `null` is a legal value. The existing `!== undefined` check is already correct; drop the `as Record<string, unknown>` casts, and stop collapsing a `null` value to "absent" in `details`.
- Set `maxBufferSize` on `StdioClientTransport`. v2 caps a single stdio message at **10 MB** and *closes the connection* when a message exceeds it (v1 buffered without limit). A large base64 image result would currently trip Cortex's reconnect path. Pick a Cortex default (and consider an `McpStdioConfig.maxMessageBytes` override).
- Use the real Cortex version in the client `Implementation` instead of the hard-coded `'1.0.0'`.
- No codemod needed: four import lines and one call shape. The codemod (`npx @modelcontextprotocol/codemod@latest v1-to-v2 .`) is an option, but it would also rewrite the integration test's v1 server fixture, which we want to keep on v1.

**Tests**
- Update the four `vi.mock` paths and the `callTool` call-shape assertions (`[params, schema, options]` becomes `[params, options]`).
- Add tests for the two pre-migration fixes if they did not land separately.

## Phase 2: behavior changes to absorb and test

| Change in v2 | Effect on Cortex | Action |
| --- | --- | --- |
| `listTools()` without a cursor walks **every page** (capped by `listMaxPages`, default 64) | **Fixes a bug:** v1's `listTools()` returns only the first page, so tools past page one on a paginating server are silently missing today | Test with a paginating fixture |
| `listTools()` returns empty when the server did not advertise `tools`, instead of sending the request | Tool-less servers connect with zero tools rather than failing discovery | Assert the new behavior |
| An uncompilable `outputSchema` fails only that tool, at call time (v1 threw from `listTools()`) | One bad tool no longer takes down a whole server's discovery | Test |
| Error messages lose the `MCP error <code>: ` prefix; local failures are `SdkError` with a string `code` | Text the model and consumers see changes. Nothing in the repo matches the prefix | Note in the changelog |
| A tool call to an unknown tool rejects with `ProtocolError(-32602)` on v2 servers (instead of an `isError` result) | Wrapper already throws on both paths | None |
| Non-JSON lines on a server's stdout are skipped instead of erroring | Servers that log to stdout (tsx, nodemon) stop breaking the connection | None |
| Redirects on the HTTP transport follow only same-origin by default | Static `headers` (often credentials) no longer follow a cross-origin redirect | Note in the changelog |
| On a 2026-era connection, `listTools()` may be served from a response cache for the server's `ttlMs` | A reconnect or explicit refresh could see a stale list | Pass `cacheMode: 'refresh'` when rediscovering after reconnect |

**Compatibility tests to add** (real subprocesses, not mocks):
1. A 2025-era server built with the v1 server SDK (the existing fixture pattern), covering connect, pagination, progress, crash mid-call, abort and oversized output.
2. A 2026-era server built with v2's `serveStdio`, which serves both eras, to exercise the new protocol paths.
3. The MXC sandbox integration test keeps its v1 fixture unchanged; only the client side moves.

## Phase 3: opt in to protocol 2026-07-28

By default the v2 client performs the same 2025 `initialize` handshake as v1, byte for byte, so Phase 1 changes nothing on the wire. Speaking the stateless revision is a separate opt-in:

- Add `protocol?: 'legacy' | 'auto' | '2026-07-28'` to `McpStdioConfig` and `McpHttpConfig`, mapping to `versionNegotiation.mode` (`legacy`, `auto`, or `{ pin }`). Default `legacy` for now.
- Expose the negotiated era in `McpConnectionState` (`client.getProtocolEra()`) so consumers can see it.
- **Caveats for `auto` over stdio**, which is why it should not be the stdio default:
  - The SDK probes by spawning a short-lived **sibling** server process from the same parameters. It inherits Cortex's sandbox wrapping (same command), but Cortex's PID listeners never see it. The SDK reaps it, but the process tracker's force-kill safety net does not cover it.
  - A legacy server that ignores unknown requests stalls `connect()` for the full probe timeout before falling back. Set `probe.timeoutMs` explicitly.
- Over HTTP, `auto` is safer: a dead server fails rather than being misreported as legacy, and there is no extra process. A reasonable later default is `auto` for HTTP and `legacy` for stdio.
- Consider caching the probe verdict per server (`connect(transport, { prior })`) to skip the probe on reconnects.

Once on 2026-07-28 over HTTP, the SDK handles the new mechanics itself: the per-request `_meta` envelope, cancellation by closing the request stream, `Mcp-Param-*` headers, and `subscriptions/listen`.

## Phase 4: new capabilities worth considering

Each is a separate decision, not part of the migration. All fit the framework rule: Cortex exposes a hook or option, the consumer supplies policy.

1. **Live tool-list updates.** Today Cortex only rediscovers tools on connect or reconnect, so a server that adds or removes tools at runtime goes unnoticed. The client's `listChanged` option re-fetches on `notifications/tools/list_changed` and, on 2026-era connections, opens the required `subscriptions/listen` stream automatically. Wire it to `emitToolsChanged()`. Tool-list changes invalidate the prompt cache, so deferred tools are the natural pairing. (The option also exists in v1.29, but the 2026-era subscription handling is v2-only.)
2. **MCP skills (SEP-2640).** `@modelcontextprotocol/client/ext/skills` lists a server's skills and reads their `SKILL.md` and reference files, verifying size, digest and frontmatter against the server's listing. This maps directly onto Cortex's skill registry and progressive disclosure. Server-supplied skills are untrusted instructions, so loading them needs a consumer approval hook. The extension API is marked experimental.
3. **HTTP authentication.** Today HTTP servers get static headers only. v2's transport takes an `authProvider`: a bearer-token callback (`token()`, optional `onUnauthorized` refresh), the OAuth authorization-code flow, or client credentials / private-key JWT for machine auth. A consumer-supplied provider passthrough on `McpHttpConfig` fits Cortex's `getApiKey`-style callbacks. A custom `fetch` (proxies, logging middleware) is the same kind of passthrough.
4. **Server instructions.** `client.getInstructions()` returns the server's usage guidance. Cortex currently discards it; it could feed a context slot. Available in v1 too, so this could land any time.
5. **Elicitation.** Servers can ask the user for structured input (a form or a URL to open). A consumer callback (`onMcpElicitation`) would let Cortex Code reuse its prompt UI. On 2026-era connections the same handler is fulfilled in-band through `input_required` results, automatically. Sampling and roots are deprecated in 2026-07-28 and not worth adding.
6. **OpenTelemetry.** The v2 client emits spans and metrics for every MCP request (following the MCP semantic conventions) whenever the host registers an OpenTelemetry SDK, and propagates trace context to the server. Free for consumers that already use OTel; nothing to build, just document it.

## Release and documentation

- **Versioning.** No SDK object or type crosses Cortex's exports, so consumers need no code changes. Visible behavior changes (error message text, complete pagination, the stdio message cap, the redirect policy) belong in the changelog. A minor bump fits Cortex's pre-1.0 versioning.
- **Docs to update with the swap:** `docs/cortex/mcp-integration.md` (package name, pagination, error handling, connection-close behavior). The inspector docs already describe its v2 server.
- **OpenTelemetry.** The v2 SDK docs describe built-in spans and an `openTelemetry: false` switch, but no OTel code ships in the released 2.4.0 client. Cortex sets the switch off once it exists, so a consumer's global OTel setup can't make Cortex emit MCP spans or forward trace context to servers.

## Build order

1. ~~Fix the `onclose` wiring and pass the abort signal, with tests.~~ Done (`fix(cortex): reject in-flight MCP calls…`).
2. ~~Phase 1 swap, plus the Phase 2 compatibility tests and `mcp-integration.md`.~~ Done.
3. ~~Phase 3 opt-in protocol setting.~~ Done: `protocol` and `protocolProbeTimeoutMs` on both configs (default `legacy`), era on `McpConnectionState`, verdict replayed on reconnect.
4. ~~HTTP authentication.~~ Done: `auth` on `McpHttpConfig` (bearer, client credentials, private-key JWT, OAuth provider), `McpAuthorizationRequiredError`, `finishAuth`.
5. ~~Server instructions.~~ Done: the MCP Server Instructions system prompt section (per-server blocks, server-supplied framing, 4,096-character cap), `serverInstructions: false` opt-out, `getServerInstructions()`.
6. ~~Elicitation.~~ Done: `setMcpElicitationHandler` on `AgentLoop`, `CortexAgent` and `McpClientManager`; form and URL modes; one handler for both eras; capability declared only with a handler; decline without one.
7. ~~Live tool-list updates.~~ Done: tools refresh when the server reports a change and the loop applies the new catalog at the next safe boundary. See [mcp-live-tool-updates.md](./mcp-live-tool-updates.md).
8. MCP skills and the OpenTelemetry switch stay open work (see `docs/open-work.md`).
