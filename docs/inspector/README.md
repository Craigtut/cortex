# Cortex Inspector

> **STATUS: IN DEVELOPMENT.** The probe, the hub, the web UI (all six views: Story, Timeline, Context, Memory, Cache, Gates) and the stdio MCP server work. Still open: the HTTP MCP endpoint, and several designed tools and panels. See [build-plan.md](build-plan.md) and [agents.md](agents.md) to connect a coding agent.

An attachable debugger for any process that embeds Cortex. You start the inspector, it lists every running Cortex app on the machine, you click one, and that app switches on its instrumentation and streams its internals: the exact context of every LLM call, how each request was composed, where the prompt cache broke and why, the full observational memory lifecycle, talker and reasoner traffic, safety and permission decisions, and live state. Coding agents see the same data through MCP, including whatever you have selected in the UI.

Consumers such as Cortex Code get this without writing any debug features. Cortex carries the instrumentation, dormant until a verified inspector attaches.

## Why build our own

Generic LLM tracers (Langfuse, Phoenix, OpenTelemetry GenAI) model calls and spans. They show a list of calls and token counts. They can't show what matters most in Cortex: how each request was assembled from slots, observations, history and injections; why a cache prefix broke; what the observer buffered and when it activated; how two concurrent peer loops hand work to each other. The inspector is built around those concepts. OpenTelemetry export can be added later as a lossy adapter over the same records.

## The pieces

| Piece | Where | Role |
|---|---|---|
| **Probe** | `packages/cortex/src/inspector/` | In-process instrumentation, attribution, the connection client, the disk recording sink. Dormant by default. No dependencies beyond `node:` modules. |
| **Protocol** | `packages/cortex/src/inspector/protocol/`, exported as `@animus-labs/cortex/inspector` | The typed, versioned record format and the wire messages. The contract between probe and hub. |
| **Hub** | `packages/cortex-inspector` | A local server: authenticates apps, ingests records, stores them in SQLite, runs analysis (cache verdicts, memory lifecycle), and serves the HTTP API and live feed. |
| **Web app** | `packages/cortex-inspector/web` | React UI served by the hub on localhost. |
| **MCP server** | `cortex-inspector mcp` | A separate stdio process launched by the coding agent. It reads the hub HTTP API or opens the store read-only when no hub is running. |

```
 Cortex app (any consumer)                         cortex-inspector (hub)
┌─────────────────────────────────┐   dials out  ┌──────────────────────────────┐
│ instrumentation points          │ ───────────▶ │ 127.0.0.1:9737 /app          │
│   │ (inert until attached)      │  HMAC auth   │ ingest ─▶ SQLite store       │
│   ▼                             │ ◀─────────── │ analysis (cache, memory)     │
│ probe ─ recorder ─ connection   │ enable,      │ HTTP API + live feed ─▶ web  │
│        └─ disk sink (optional)  │ snapshot     │                              │
└─────────────────────────────────┘              └──────────────────────────────┘
                                                   ▲ HTTP API (or store without hub)
Coding agent ◀────── stdio ──────▶ cortex-inspector mcp
```

## Documents

| Document | Contents |
|---|---|
| [product-design.md](product-design.md) | Who it's for, the questions it answers, design principles, information architecture, every view, the agent experience, the design process and the UI stack |
| [architecture.md](architecture.md) | Probe lifecycle, attribution, instrumentation points, recorder and dedupe, transport, hub internals, store, cache analysis, memory reconstruction, MCP, performance budgets |
| [protocol.md](protocol.md) | Record envelope, every record kind, wire messages, handshake, snapshots, versioning |
| [security.md](security.md) | Threat model, the shared key, mutual authentication, browser protections, production posture |
| [agents.md](agents.md) | Connecting coding agents (Claude Code, Codex, Cortex Code) to the MCP server, and its tools |
| [decisions.md](decisions.md) | The decision record, with rejected alternatives |
| [build-plan.md](build-plan.md) | Workstreams, ordering, integration milestones, testing strategy |

## Glossary

- **Target**: one OS process running Cortex, live or recorded.
- **Agent**: one `CortexAgent` (or standalone `AgentLoop`) inside a target. Identified by `agentId`.
- **Loop**: one `AgentLoop` inside an agent, identified by `loopPath`: `talker`, `reasoner`, `main` (passthrough), `reasoner/task-7` (sub-agent), `lookup/lk-2`.
- **Call**: one LLM request and its response, from any path (agentic turn, observer, reflector, WebFetch summary, action safety check, consumer one-shot).
- **Purpose**: why a call happened: `turn`, `observer`, `reflector`, `webfetch`, `action_classifier` (one call per Cortex Code classifier pass), `utility`, `structured`, `direct`, `key_validation`, or `other`. Older recordings can contain `bash_classifier`, the retired Bash-only model check; Inspector reads it as a separate historical purpose.
- **Segment**: a contiguous part of a request's context with one origin: system head, tools, a slot, observations, history, stable injections (ephemeral context, loaded skills), volatile injections (background task state), headline block, current tick.
- **Composition manifest**: the per-call record of segments, cache breakpoints and what compaction removed.
- **Dormant / connected / attached / recording**: the probe's states (see architecture.md).
