# Exec mode (`cortex exec`)

> **STATUS: BUILT (version 1), 2026-12-05.** Not yet run against a live provider or under Harbor.

Run Cortex Code without the TUI: give it a task, let it work until it's done, get the answer and a machine-readable record, exit.

## Who uses it

| Use | Shape |
|---|---|
| Evals and benchmarks (Harbor, Terminal-Bench) | One task per run inside a container. Needs the full event record, usage, cost, and a clean exit status |
| CI and scripts | "Fix the lint errors", a PR review step. Needs the final answer on stdout and a meaningful exit code |
| Agent to agent | Another agent shells out to Cortex Code as a sub-agent. Same as scripts |
| Resumed sessions | A multi-step eval task, or a scheduled job continuing an earlier session. Needs `--resume` |
| Embedding (later) | An IDE or desktop app driving a long-lived process over stdin and stdout. Needs an input protocol, see [Later](#later) |

Version 1 serves the first four. They're all one-shot.

## Why Cortex Code and not Cortex

Benchmarks measure a complete agent: model, prompt, tools and loop together. Claude Code and Codex are complete agents. Cortex isn't, by design: the consumer supplies the identity and domain prompt and chooses the tools. Cortex Code is our reference consumer, so it's what we compare against other harnesses. For changes to Cortex itself (a new memory system, say), Cortex Code is the test vehicle: hold it constant, swap only the Cortex component, compare.

The ownership split follows the [Cortex boundary](../../CLAUDE.md):

- **Cortex** owns the event schema: the [session stream](../cortex/session-stream.md), a projection of the session log and agent activity any consumer can use.
- **Cortex Code** owns the command: flags, stdin and stdout, exit codes, permission policy, sandbox choice, and writing the stream as JSONL.

## Usage

```
cortex exec [options] [prompt]
```

The prompt comes from the argument, or from stdin when the argument is omitted or `-`. With no argument and a terminal on stdin, it's a usage error. It never waits for terminal input.

A model named with `--model` is used or the run fails with exit code 2. The interactive fallback to the provider's default model (for a stored model id that was retired) applies only when the model came from config or stored defaults.

| Option | Meaning |
|---|---|
| `--json` | Write the event stream to stdout as JSONL instead of the plain-mode output |
| `-o, --output <file>` | Also write the final reply to a file |
| `--model <id>`, `--provider <id>` | Override the configured model and provider |
| `--effort <level>` | `off`, `minimal`, `low`, `medium`, `high`, `max` |
| `--duplex`, `--no-duplex` | Agent mode, same as the interactive flags |
| `--yolo` | Approve every permission ask (the catastrophic floor and tool-internal safety checks still apply) |
| `--sandbox <rung>` | `restricted`, `workspace`, `trusted` or `off`, for this run only. Not remembered for the workspace |
| `--max-cost <usd>` | Stop the run when spend reaches this. Maps to `duplex.maxTotalCost` in duplex and a lifetime `budgetGuard.maxCost` in passthrough |
| `--resume <session-id>` | Continue a saved session |
| `--continue` | Continue the most recent session for this directory |
| `-C, --cd <dir>` | Working directory |
| `--include-reasoning` | Include `reasoning` events (working-tag text and thinking) in `--json` output |

## Output

### Plain mode (default)

- **stdout:** the final reply only, followed by a newline. `result=$(cortex exec "...")` captures exactly the answer.
- **stderr:** progress for a person watching: replies as they arrive (in duplex, the talker's acknowledgment and progress updates), one line per tool call, errors and memory notices, and a closing summary line (status, duration, turns, cost).

When stdout and stderr are the same terminal, the final reply has already been shown on stderr, so it isn't repeated on stdout. Whenever stdout is captured (a pipe, a file, `$(...)`) it gets the reply.

This matches `claude -p` and `codex exec`, which both print only the final answer to stdout. Codex also sends its progress to stderr. It's the standard Unix split: stdout is the product, stderr is diagnostics. It also resolves the duplex question: the fast acknowledgment is visible immediately to anyone watching, and a script still gets a clean answer.

### JSON mode (`--json`)

One JSON object per line on stdout. Nothing else goes to stdout. Diagnostics stay on stderr.

The stream is the Cortex [session stream](../cortex/session-stream.md), wrapped in two events Cortex Code adds about the invocation:

**`exec.started`**: first line.

| Field | Contents |
|---|---|
| `cliVersion` | Cortex Code version |
| `cwd` | Working directory |
| `sessionId` | This session's id. Pass it to `--resume` to continue |
| `resumed` | Whether this run continued a saved session |
| `permissions` | `'yolo'` or `'deny-asks'` |
| `sandbox` | The rung in force, and its enforcement status |
| `maxCostUsd` | The cap, or null |

**`exec.completed`**: last line.

| Field | Contents |
|---|---|
| `status` | `'completed'`, `'failed'` or `'aborted'` |
| `exitCode` | The process exit code |
| `finalReply` | The final reply text, or null |
| `durationMs` | Wall time of the whole run |
| `usage` | Total spend for the run: the run's `settled.usage`, or null if it never settled (an abort that didn't wind down within the grace period) |
| `error?` | `{ category, message }` when status is `failed` |

Between them come the session stream's events: `session.opened`, log entries, tool calls, memory events, and `settled`.

Agent facts (mode, models, loops) live in `session.opened`. Invocation facts (version, cwd, policy) live in `exec.started`. Neither repeats the other.

## When a run is done

A run ends at the first `settled` after the prompt: the facade's `workSettled` predicate. In passthrough that's when the loop finishes. In duplex it's when the reasoner has delivered and the talker has relayed it, with no sub-agents running, no parked deliveries and no pending asks. The final reply is `settled.finalReply`: the last thing the user was told.

Status:

- `completed`: work settled with no fatal error.
- `failed`: the prompt threw (anything but a user abort), or a fatal `error` entry was logged during the run, or the cost cap was hit. A fatal error counts even when the talker later explains it conversationally. For an eval, "the provider gave up and the agent said so" is an infrastructure failure, not a finished task.
- `aborted`: SIGINT or SIGTERM. The agent is aborted, the session is saved, and `exec.completed` is still written.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | `completed` |
| 1 | `failed` |
| 2 | Usage or setup error: bad flags, no prompt, no provider configured. Nothing ran |
| 130 | Aborted by SIGINT |
| 143 | Aborted by SIGTERM |

## Permissions

No one is present to answer a prompt, so:

- Everything that's decided without asking still runs: allow and deny rules, the catastrophic floor, read-only access inside the project, sandbox-enforced shell auto-approval.
- Anything that would prompt is blocked, and the model is told why ("no one is available to approve this"), so it can work around it.
- Network egress that would prompt is denied.
- MCP elicitation (a server asking the user for a form or a URL) is not offered: exec registers no handler, so servers are told this client cannot elicit and use their own fallbacks, even under `--yolo`. A server that asks anyway is declined by Cortex and logged.
- `--yolo` approves every ask except the ones only a person may answer, which are blocked like any other unanswered ask: leaving the sandbox for a command, a recursive delete of the project or a folder above it, and access to a sensitive location (a write to a shell startup file, a git hook or config that runs commands; a read of keys, tokens or saved logins). These hold with the sandbox off too. Evals always pass `--yolo` and run inside a container, which is the real isolation boundary, together with `--sandbox off`, so a task that needs to edit `~/.bashrc` or install a git hook can't do it from an eval.

Project trust gates (project MCP servers, hooks, skills) can't prompt either. A workspace that was already trusted interactively keeps its trust. An untrusted one runs without its project extensions. Exec never grants trust.

Duplex needs nothing special here. Cortex Code's resolver returns allow or block, never `ask`, so a blocked call never waits in the duplex broker.

## Sessions and persistence

Exec sessions are ordinary Cortex Code sessions: saved under `~/.cortex/sessions/`, with the same checkpoints and durable transcript, listed by `/resume`. Nothing is written into the working directory. So an interactive session can pick up where an exec run left off, and the reverse.

`--resume` restores the saved session, then runs the new prompt. That's how a multi-step eval task carries memory across steps the way a user's session does.

## Architecture

### One agent setup, two front ends

Today all agent setup happens inside `Session.start()`, interleaved with TUI setup:

- sandbox init and `CortexAgent.create`
- the utility model
- the system prompt and project context slots
- the environment block
- MCP connections, hooks and skills
- effort reconciliation

If exec assembled its agent through its own copy of those steps, the agent we benchmark would drift from the agent users run. So the setup moves out of `Session` into a builder that both front ends call:

- `session/session-services.ts` builds the collaborators every session runs on (permission broker, sandbox state, trust gates, model selection, status view, checkpoints, transcript writer, activity reporter, turn runner). Both front ends call it, so what decides what the agent may do, and what is kept of it, can't drift.
- `session/agent-setup.ts` owns the agent's assembly in order: load permission rules, resolve the sandbox, create the agent, apply slots and the environment block, connect MCP servers, load hooks, register skills, reconcile effort. Its inputs are the collaborators it configures, not the TUI.
- `session/session-records.ts` wires the durable records (checkpoints, transcript, activity) to the agent's events. `session/agent-events.ts` wires only what the TUI shows.
- `session/turn-runner.ts` is the turn path for both: transcript record, environment refresh, pre_turn hooks, prompt. With no app it skips rendering and reports how the turn ended.
- `providers/launch-model.ts` resolves the starting provider, model, utility model and effort for both entry points.
- `Session` keeps what is interactive: the TUI, the title manager, MCP hot reload, update prompts, slash commands, the input loop.
- `exec/` holds the new front end.

The collaborators already worked with no TUI attached: each reads the app through a getter and handles null. With no app the permission broker blocks with a reason the model can act on, and trust gates skip without recording a decision.

### The exec front end

| Module | Owns |
|---|---|
| `exec/args.ts` | Parsing and validating `cortex exec` flags |
| `exec/launch.ts` | Everything resolved before anything runs: working directory, prompt, config, credentials, model, the session to resume. A failure here is exit code 2 |
| `exec/run.ts` | The composition root for one run: builds the collaborators, calls the shared agent setup, restores on `--resume`, submits the prompt, waits for settlement, saves, decides status |
| `exec/output.ts` | The two output modes: JSONL (session stream plus the exec envelope) and plain (stdout answer, stderr progress) |

`index.ts` dispatches `exec` the way it already dispatches `complete`. Model and provider resolution moves out of `index.ts` into one function both entry points use. Exec fails with exit code 2 instead of starting first-run setup when no provider is configured.

### What stays out

- `exec/` imports no TUI module itself. The shared collaborators still import a few TUI types and components (the trust gate's overlay, the spinner label), so they load but never render.
- No exec-only agent behavior. If exec needs the agent to behave differently, that's a Cortex Code config option both front ends honor, or it doesn't happen.

## Testing

- Args: every flag, stdin handling, usage errors.
- Runs drive a real `CortexAgent` over the existing scripted-loop harness (`tests/helpers/duplex-harness.ts`), in both modes:
  - JSONL order and content
  - the plain-mode stdout/stderr split
  - status and exit code for completed, failed, aborted and cost-capped runs
  - `--resume` continuing a session
  - permission asks blocked without `--yolo`
- Duplex: replies stream before `exec.completed`, and `finalReply` is the talker's closing reply, not its acknowledgment.
- Parity: the interactive session and exec hand `CortexAgent.create()` the same config for the same inputs (data and hooks). Everything after creation (slots, environment, extensions, effort) runs through the one shared `setUpAgent`, so it has no second copy to drift.

## Later

Tracked in [open-work.md](../open-work.md).

- **Stream input (`--input jsonl`).** Keep the process alive and read user messages from stdin, for embedding. Output is unchanged. Duplex asks already work through conversation (the client answers with a user message). Passthrough needs an explicit permission-response message, and Cortex Code's resolver would return `ask` in that mode so asks route to the client.
- **`reply.delta` streaming**, once Cortex has a user-facing delta stream in both modes (see the session stream doc).
- **Structured final answers** (like Codex's `--output-schema`), using Cortex's structured completion.
- **`--max-turns`**, once there's a clear meaning for a turn cap across talker and reasoner.
