# Open work

Work we've decided to do later, in one place. Each item says what it is, what would trigger it, and where its design lives. Detail belongs in the linked doc, not here. When something starts, move it to its design doc's build order and delete it from this list.

## In progress

- **Evals: first Terminal-Bench run.** `cortex exec` has run live in both modes and the Harbor adapter in `evals/` has run a trial in Docker. The 5-task smoke run is done. The `tb2-baseline` pass scored 40 of 83 (48%), well below published Terminal-Bench 2.0 harness scores. The Bash safety false positives it found are fixed by the command safety redesign. Next, with maintainer approval: a dev-subset run in auto mode ([command-safety-design.md](./cortex/command-safety-design.md), build step 9).

## Headless and embedding (Cortex Code)

- **Host interface for interactive prompts.** Today a front end with no UI blocks permission asks, denies network asks, skips trust prompts and declines MCP elicitation. A host app (Reverie, an IDE) wants to show and answer them itself. What we know about the shape:
  - Four kinds of prompt: tool permission, network access, project trust (MCP servers, hooks, skills), and MCP elicitation (a server's form or URL, `mcp/elicitation.ts`; not yet recorded in the activity stream). Notices and status updates go the same direction but take no answer.
  - The permission broker already serializes tool and network prompts and records each ask in the activity stream so a companion app can answer out-of-band.
  - Likely interface: a host object with `ask(request) -> Promise<decision>` over a typed union of those kinds, plus `notify` and `status`, replacing the `getApp: () => App | null` the collaborators take now. The TUI, exec and an embedding app each implement it.
  - Trigger: Reverie needing it, or stream input below (its first real consumer).
- **Stream input (`cortex exec --input jsonl`).** Keep the process alive and read user messages and permission answers from stdin, for hosts in other languages. Built on the host interface. See [exec-mode.md](./cortex-code/exec-mode.md#later).
  - **Turn MCP elicitation back on in exec** once it can answer. Today exec registers no elicitation handler, so servers are told it cannot elicit and use their own fallbacks. When exec gains interactivity (stream input or a host), register the shared handler from `session-services` in `exec/run.ts` so servers can ask.
- **Cortex Code core as its own package.** The coding-agent layer (session services, agent setup, records, turn runner, launch resolution) is split from the TUI inside `packages/cortex-code`. Make it a package a host can install once a second consumer exists and the host interface has settled.
- **`reply.delta` streaming.** Live user-facing text in the session stream, in both modes. Needs a facade-level sanitized delta stream in passthrough (duplex has `talker_delta`); the TUI should then use it instead of stripping working tags itself. See [session-stream.md](./cortex/session-stream.md#streaming-text-later).
- **Status on the session stream.** Context usage, model and sandbox state, which the TUI footer shows and an embedding UI would too.
- **Structured final answers** (like Codex's `--output-schema`), using Cortex's structured completion.
- **`--max-turns`** for exec, once a turn cap has a clear meaning across talker and reasoner.

## Evals (after the first run)

- **Tool switches for exec.** Harbor's `disable_web_search` (benchmark integrity: an agent with web access can look up a task's reference solution) needs a way to turn off Cortex Code's WebFetch from `cortex exec` or config. The adapter refuses the option until then.
- **Subscription auth for evals.** Running trials on a Claude or ChatGPT subscription instead of API keys. Copying the login into containers doesn't work: one container's refresh rotates the token out from under the others and the host. The design: a `cortex auth export --min-valid <dur>` command refreshes on the host under the credential lock and prints an access-token-only credential, which the adapter writes into each container. Verify first that pi uses a credential with no refresh token, and that exported access tokens survive a host refresh. Subscription usage caps also make full runs slow; rate-limit failures must be retried, not scored. Trigger: wanting to bench without API credits.
- **ATIF trajectories.** Convert the exec stream to Harbor's `trajectory.json` so `harbor view` can show Cortex Code trials like other agents'.

See [evals/README.md](./evals/README.md#later) for each:

- Memory pressure: the same benchmark with a squeezed context window.
- Memory quality: a private suite of multi-step tasks whose constraints live only in conversation.
- Duplex vs passthrough on the same tasks.

## Security and hardening

- **Command safety: Windows still runs the old checks.** On Windows the parsed assessment runs behind the older critical-path rule and path validation (`windows-path-checks.ts`), and the obfuscation guards stay on for every command. Now that real PowerShell's parse is compared on every machine, those can come out. Trigger: false refusals on Windows. Design: [command-safety-design.md](./cortex/command-safety-design.md), build step 2.
- **Classifier: buried lines and script text.** Every measured model sometimes allows a long file that is right except for one unrequested line; the second pass now judges every part of the action, unmeasured since. Recent tool calls also don't show a script written long before or edited in pieces, and whether to add the script's current text is untested. Trigger: a classifier miss in use. Design: [action-classifier.md](./cortex/action-classifier.md), scored with `evals/classifier/`.
- **Classifier on other providers.** Only Anthropic's and OpenAI's utility models are measured. Trigger: a provider used in auto mode.
- **Credential storage.** Extend macOS Keychain integration to OAuth credential blobs, not just API keys. Add Linux secure storage (libsecret/Secret Service) so credentials aren't plaintext JSON there. Investigate Windows Credential Manager.
- **Logging.** Sensitivity-level configuration for what gets logged, optional redaction of prompt content in local logs, and an opt-in diagnostics mode that captures extra context.
- **File permissions.** Enforce `0o600` on every sensitive file (`~/.cortex/credentials.json`, `settings.json`, `trusted-mcp.json`), on creation and update, and tighten pre-existing files retroactively. Warn at startup when a sensitive file is broader than `0o600`.

## MCP

- **More fold points for deferred-tool updates.** The `_available_tools` slot catches up with the `tool_updates` notice when a run starts on a cold cache and on a model switch. It could also fold when a consumer changes another slot or compaction rewrites the prefix (needs a ContextManager change hook). Trigger: a session where the notice grows long while the cache stays warm. See [mcp-live-tool-updates.md](./cortex/mcp-live-tool-updates.md).
- **MCP skills (SEP-2640).** Servers can serve skills (`skills/list`, `skills/get`, verified `SKILL.md` and reference files); the v2 client has `@modelcontextprotocol/client/ext/skills` (experimental). Maps onto the skill registry's progressive disclosure, but server skills are untrusted instructions. The SEP requires: label the source server and never let a server skill shadow or pass as a local one; no host-side execution (hooks, frontmatter scripts, `!` commands) without per-skill approval; ignore `allowed-tools` unless approved; reads limited to the skill's own server; approvals bound to the file URIs and digests and revoked when they change (digests are unsigned, not a security boundary); cache writable only by the host and outside local-skill discovery paths. Claude Code ships it in public beta (an "Allow this version" prompt, hooks and `allowed-tools` ignored, not in headless mode); VS Code has it behind an experimental setting with per-server consent; Codex, Goose and Gemini CLI have only requests or prototypes. Cortex would need a consumer approval hook (per skill version) in the skill registry. Trigger: a consumer that wants server-supplied skills, or the extension leaving experimental.
- **Turn off MCP OpenTelemetry.** The v2 SDK documents built-in spans and trace propagation with an `openTelemetry: false` client option, but 2.4.0 ships no telemetry code. When a release adds it, pass `openTelemetry: false` in `McpClientManager.createClient` so a consumer's global OTel setup cannot make Cortex emit MCP spans or forward trace context to servers. Trigger: the next `@modelcontextprotocol/client` upgrade.

## Housekeeping

- **MXC launcher tests need Node 24.** `tests/unit/sandbox/mxc-launcher.test.ts` executes the launcher's `.ts` file directly, which Node 22 can't do, so those three tests fail on a Node 22 machine. The repo requires Node 24; local machines on 22 see them fail.
