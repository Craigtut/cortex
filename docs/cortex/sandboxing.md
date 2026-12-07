# Sandboxing

Cortex owns sandboxing as an opt-in framework capability. All policy and platform implementation code ships in `@animus-labs/cortex`. Consumers choose whether to enable it and supply settings; they do not construct a backend for ordinary use. See the [consumer guide](./sandbox-consumer-guide.md) for configuration.

## Ownership

```mermaid
flowchart TD
    Consumer[Consumer settings and permission callbacks] --> Agent[CortexAgent]
    Agent --> Session[SandboxSession: policy, network decisions, lifecycle]
    Session --> POSIX[Private runtime process: macOS / Linux]
    Session --> Windows[Native Windows provider]
    Agent --> Loops[Reasoner, talker, lookup and sub-agent loops]
    Loops --> Session
```

`CortexAgent.create()` resolves sandbox settings before creating its loops. A managed session creates the default policy and private temporary directory, initializes the platform backend, and checks enforcement. All resident loops, sub-agents, and framework-owned stdio MCP processes borrow that same session. Loops never dispose it. The facade shuts down its loops and owned MCP connections before disposing the sandbox and removing the temporary directory. Failed creation also cleans up.

The framework defaults to sandboxing disabled. `sandbox: true` enables workspace containment with strict enforcement. An object can select a rung and override settings. No extra setup callbacks are required.

## Why the package boundary changed

The July 2026 design intentionally put enforcement in a separate package to keep Cortex's dependencies small and make the backend replaceable. It placed backend initialization, policy construction, temporary-directory creation, network wiring, and cleanup in consumers.

That separated a framework capability from the framework that needed to own its lifetime. It also made Cortex Code responsible for mandatory in-process file protections that any consumer needs. The revised design keeps replaceable platform modules and the `SandboxProvider` contract inside Cortex, while making the framework own the complete default setup. The runtime dependency is pinned and isolated behind the provider interface. Consumers no longer install a sandbox package.

## Module boundaries

| Module | Responsibility |
| --- | --- |
| `sandbox/options.ts` | Public opt-in settings and validation. |
| `sandbox/session.ts` | Policy, temporary directory, enforcement checks, status, and owned backend lifetime. |
| `sandbox/policy.ts` | Trust presets, protected paths, domain matching, credential names. |
| `sandbox/file-policy.ts` | In-process built-in tool path boundary, including symlink resolution. |
| `sandbox/network-policy.ts` | Shared network policy and session grants. |
| `sandbox/factory.ts` | Platform selection. |
| `sandbox/backends/runtime-process.ts` | Private macOS/Linux worker lifecycle and IPC. |
| `sandbox/backends/runtime-worker.ts` | Worker-side runtime adapter. |
| `sandbox/backends/runtime.ts` | Translation to pinned sandbox-runtime and OS wrapper generation. |
| `sandbox/backends/mxc.ts` | Windows MXC BaseContainer provider: probe, domain proxy, per-command request, status. |
| `sandbox/backends/mxc-request.ts` | Pure `SandboxPolicy` to MXC request mapping and Windows command-line quoting. |
| `sandbox/backends/mxc-launcher.ts` | Self-contained per-command launcher process that owns the MXC SDK. |
| `sandbox/backends/mxc-host.ts` | Host I/O for the MXC provider: SDK location, launcher copy, read-set snapshot, probe, proxy. |
| `sandbox/classify.ts` | Structured denial diagnostics. |

Platform modules never depend on Cortex Code. The facade has a thin lifecycle integration, and AgentLoop borrows the provider contract. Cortex ships no native binaries: macOS and Linux use the runtime's system wrappers, and Windows uses Microsoft's MXC runtime, installed as an optional peer dependency.

## Policy and approval

Containment limits what an executing command can access. Permission callbacks decide when a human must approve an operation. Approving a built-in file tool does not bypass its sandbox policy. A single-command Bash escalation is separately authorized and does not change the session policy.

| Rung | Filesystem policy | Network policy |
| --- | --- | --- |
| `restricted` | No workspace writes; secret reads denied. | No egress. |
| `workspace` | Write workspace roots and private temp; secrets and dangerous configuration protected. | Seeded registries, configured allowlist, optional host decisions. |
| `trusted` | Same filesystem boundary as workspace. | Open HTTP/S through the proxy, subject to explicit denials. |
| `off` | No sandbox boundary. | No sandbox gate. |

The runtime has narrow OS-required writable exceptions even in restricted mode; it is not a claim that every byte on the filesystem is read-only. Roots come from trusted configuration and cannot widen when a tool changes its working directory. Consumers add their own settings and secrets to the built-in deny lists.

Policy changes belong to trusted host code. `setSandboxRung()` requires settled agent work, rejects concurrent changes, and blocks new tool execution during a transition. Connected stdio MCP servers must be disconnected before a policy change and reconnected afterward so they launch under the new OS profile. Consumers own persistence and the decision to expose policy changes to users.

## Platform enforcement

On macOS and Linux, Cortex uses pinned `@anthropic-ai/sandbox-runtime` 0.0.79. It generates Seatbelt profiles on macOS and bubblewrap/seccomp wrappers on Linux, with a proxy for domain-controlled network access. Linux requires working `bubblewrap`, `socat`, and `rg` on `PATH` (the runtime's dependency check refuses without ripgrep); available binaries alone do not prove that user namespaces are usable. The runtime also offers proxy-side credential masking (secrets replaced by sentinels in the child and substituted back at the TLS-terminating proxy); Cortex does not use it yet and scrubs credential environment variables instead. Upstream accepts a `:port` suffix on domain entries, but Cortex's in-process matcher (used by WebFetch) does not, so a port-scoped entry allows shell traffic on that port while WebFetch treats it as unmatched (falling through to `resolveNetworkAccess`, else deny).

The upstream runtime owns process-global policy, proxy state, and temporary-directory environment. Each managed root agent therefore gets a private worker process. Two agents can use different roots and policies without overwriting each other's runtime state. Disposing one agent leaves the other agent's backend active. The host environment is not modified.

Native Windows uses MXC BaseContainer, described in the next section. When MXC is available it reports filesystem and network `enforced`. Otherwise it reports `none` with the reason; there is no weaker Windows backend. Real-host validation is pending; see the checklist in [the Windows runbook](./windows-sandbox-build.md).

`SandboxStatus` reports actual enforcement. Managed setup requires all requested dimensions by default and refuses unavailable or partial enforcement. `requireEnforcement: false` explicitly permits degraded operation. Cortex Code chooses that fallback explicitly to retain its existing behavior and displays the result; this is a consumer preference, not a framework default.

## Windows backend: MXC BaseContainer (design)

Native Windows uses Microsoft eXecution Containers (MXC 1.0.0, `@microsoft/mxc-sdk`), following the approach of Codex's `codex-rs/mxc-sandbox`. Only the BaseContainer tier is used. It is enforced by the OS through the process security environment (PSEC, `CreateProcessSecurityEnvironment`), needs no elevation, and makes no host ACL changes. The AppContainer tiers (`appcontainer-bfs`, `appcontainer-dacl`) are never accepted. They are weaker and the DACL tier edits host ACLs. MXC replaced Cortex's earlier restricted-token helper (unsigned, write confinement only, no network boundary), which was removed rather than kept as a fallback.

**Provider shape.** Three modules under `sandbox/backends/`:

| Module | Responsibility |
| --- | --- |
| `mxc.ts` | `MxcSandboxProvider`: probe, host-side proxy, per-command request, status, lifecycle. Runs in the agent process and never loads the SDK. |
| `mxc-request.ts` | Pure mapping from `SandboxPolicy` to an MXC `ContainerRequest` and Windows command-line quoting. |
| `mxc-launcher.ts` | Per-command launcher process and its environment transport. It is the only code that imports the SDK. Self-contained: Node builtins and the SDK only. |
| `mxc-host.ts` | Real host I/O behind the provider's injectable seams. |

**Contract fit: a launcher process, not a contract change.** MXC's SDK owns the spawn. `spawn(request)` creates the contained process in-process through `mxc_ffi.dll` and returns an `MxcProcess` with Node streams. `wrapSpawn` and `wrapExec` return `{file, args, env}`, and four call sites depend on that shape: Bash, Grep, skill shell markers, and stdio MCP. The MCP SDK's stdio transport spawns from a command and argument list itself and cannot adopt a process someone else started. Changing the contract would touch all four and need a custom MCP transport. So the provider returns `{ file: process.execPath, args: [launcher, '--run'], env }` instead. As in Codex, the request travels in launcher-only environment chunks so the command keeps Windows' command-line budget. The launcher strips those chunks, re-runs the tier gate, calls `spawn`, pipes stdin, stdout, and stderr both ways, and exits with the workload's exit code. If the gate or spawn fails, it prints `cortex-mxc-launcher:` and a reason, exits 125, and never runs the command uncontained.

The cost is one extra Node process per command (startup plus SDK load). In return the contract stays the same, and koffi plus the native payload never load into the agent process. Kill semantics also carry over: killing the launcher closes MXC's kill-on-close job, which takes down the container's process tree. Calling `bin/<arch>/wxc-exec.exe --config-base64` directly would skip the Node hop and could set `fallback.allowDaclMutation: false`. It was rejected because `wxc-exec` is not part of the SDK's versioned API.

**Policy mapping.** MXC allowlists reads, while Cortex's policy reads everything except secrets. The mapping follows Codex:

- `readwritePaths`: the policy's writable roots (workspace roots and the session temp).
- `readonlyPaths`, the read set:
  - every logical volume root, plus a snapshot of each root's immediate children (volume-root grants do not recurse);
  - the Windows directory, Program Files, Program Files (x86), and ProgramData.

  The snapshot is taken at initialize. An entry created directly under a volume root afterwards is not readable until the next policy change.
- Read-only carve-outs inside writable roots: `denyWrite` entries (`.git/hooks`, `.git/config`, consumer config) and the host-side code the launcher runs (the launcher, the SDK and its dependencies, `node.exe`). The second group matters when a workspace contains Cortex itself. MXC ignores a read-only path that does not exist: on the real-host CI image a contained command created a missing `.git\hooks`. So a `denyWrite` carve-out that does not exist when the command is wrapped goes to MXC as a denied path instead, and becomes a read-only carve-out from the first command after it exists. When its parent is missing too, its highest missing ancestor is denied, because MXC fails the command over a denied path whose parent does not exist; under a file (`.git` in a git worktree is a file) nothing is needed, since nothing can be created there. In a workspace that is not a git repository the missing `.git` is therefore denied, and `git init` fails inside the sandbox. The Bash tool's denial note names the protected path and says to run the command outside the sandbox or ask the person.
- `deniedPaths`: the `denyRead` entries that exist when the command is wrapped. PSEC enforces these natively (`PSE_SUPPORT_FS_DENY`). `allowRead` entries become `readonlyPaths`.
- Environment: credential variables are scrubbed and the environment is passed verbatim. MXC requires `SystemRoot` and `LOCALAPPDATA` in it. `TEMP`/`TMP` name the session temp in the request's environment only: the launcher, and the SDK running in it, keep the host's temp, because contained commands can write the session temp. Windows then sets both, for the contained process, to the container's own AppContainer temp (`%LOCALAPPDATA%\Packages\<container>\AC\Temp`), as observed on the real-host CI image. The session temp stays writable by its path; the user's temp is not writable. npm's cache (`NPM_CONFIG_CACHE`) also points into the session temp for contained commands: npm fails outright when it cannot write its cache, and the host's cache must stay unwritable, or a contained command could poison what host-side npm later trusts.
- UI: `ui.disable: false`, no clipboard, no input injection, and BaseProcess UI isolation `desktop`. Clipboard isolation is partial: a contained command can't read the host clipboard or write content to it, but on the real-host CI image a contained `Set-Clipboard` empties it. That's a known MXC limitation, a nuisance rather than a leak, and the real-host check warns on it every run. Codex found PowerShell needs Win32k and desktop handles at startup.

**Network.** This follows Codex's shape rather than MXC's `runtimeConfig.networkProxy` mode:

- Allowlist and full modes:
  - egress defaults to deny, with one allow rule for `127.0.0.0/8` and `::1/128` on all ports;
  - ingress defaults to deny, and `hostLoopback` is `allow`.

  A host-side HTTP proxy applies the same domain policy and resolver as macOS and Linux. It is the pinned sandbox-runtime's proxy server, deep-imported. `HTTP(S)_PROXY` and friends point at it. A client that ignores proxy variables cannot connect, so it fails rather than bypassing the policy.
- Deny mode: egress is denied. Loopback follows `allowLocalBinding`.
- The `hostLoopback` tradeoff: PSEC host loopback is bidirectional and covers every loopback port. A contained command can reach any service listening on host loopback, such as dev servers, local databases, or a Docker TCP socket, which matches `allowLocalBinding` on macOS and Linux. Narrowing this to the proxy alone needs MXC's identity-scoped `allowedProxyPeer`, which needs a packaged proxy identity. MXC's `networkProxy` mode with an unpackaged proxy also needs `hostLoopback: allow`, so it gains nothing here.
- `allowLocalBinding: false` combined with allowlist or full egress cannot reach the proxy, so all egress is denied. That is stricter than requested and reported as a degradation.
- Schannel clients (`curl.exe`, and Git when configured for Schannel) check certificate revocation through WinHTTP, which ignores the proxy variables. Direct egress is blocked, so the check fails offline (`CRYPT_E_REVOCATION_OFFLINE`, observed for `curl.exe` on the real-host CI image) unless revocation checking is best-effort (`curl.exe --ssl-revoke-best-effort`, `git -c http.schannelCheckRevoke=best-effort`). Node-based clients such as npm do not check revocation and are unaffected.
- The host-side proxy has no SOCKS listener. It also lacks the resolved-address guard that the runtime applies inside its own manager.

**Probe and status.** `initialize()` runs the launcher in `--probe` mode against the real request shape. Each of these must hold:

- Node is 24.21 or later in the 24 line, or 26.8 or later (MXC's native stdio transfer).
- The SDK imports.
- `getAvailableBackends()` lists `processcontainer` at tier `base-container`, with `filesystemDeniedPaths` when deny paths exist and `ingressHostLoopbackAllow` when loopback is allowed.
- `probe(request)` selects `base-container` without DACL augmentation.

`getPlatformSupport()` is not used. It is always true on win32, and it runs `dism` and `wxc-exec --probe`, which can restore leftover DACLs. The launcher repeats the backend and `probe(request)` gate before every spawn. The requests Cortex builds for networked rungs (explicit egress rules, `hostLoopback: allow`) cannot fall back to an AppContainer tier anyway; MXC rejects them with a typed error. If the probe passes, status is filesystem and network `enforced` with backend `mxc-base-container`. Any failure reports `none` with the reason (for example a missing SDK, an OS build without PSEC, or a missing capability). There is no fallback to another backend. The one `partial` case is host-side code inside a writable root: when the SDK or `node.exe` lives in the workspace (a project that installs Cortex locally), it is carved out read-only, but a contained command could still shadow the SDK's dependencies through Node module resolution, and the launcher runs that code on the host. The launcher itself is always run from a private copy outside every writable root.

**Factory selection.** On win32, `createSandboxProvider` returns the MXC provider. If its probe passes, commands are contained. Otherwise status is `none` with the reason, and strict managed setup refuses. MXC needs Windows 11 24H2 or 25H2 at build `.9278` or later (KB5120998), or 26H1/26H2. The build number is never compared: KB5120998 rolls MXC out gradually and Windows Server has a different revision line, so only the runtime probe decides.

**Dependency strategy.** `@microsoft/mxc-sdk` is about 105 MB unpacked and declares no `os` or `cpu`. It depends on koffi and node-pty (another 64 MB, with prebuilds for win32 x64 and arm64) and imports koffi at module load. Listed directly, even as an `optionalDependency`, it would install on macOS and Linux too. So each release also publishes a Windows variant, `@animus-labs/cortex@<version>-win32`: package.json only, `"os": ["win32"]`, with the SDK pinned exactly as its one dependency, under the `win32` dist-tag. The published Cortex names it as an optional dependency through an npm alias, `"@animus-labs/cortex-win32": "npm:@animus-labs/cortex@<version>-win32"`, so npm fetches it (and the SDK) on Windows and skips it, dependencies included, everywhere else. This is the shape OpenAI's Codex CLI uses for its platform builds. A prerelease never satisfies an ordinary range, and `latest` stays on the main package. The alias is injected when the release is staged (`tools/release/stage-cortex.mjs`), not in the repository's `package.json`: npm records an optional dependency it cannot resolve as absent, so a lockfile written before the variant was published would break `npm ci` once it is. See [`release.md`](../release.md) for the release sequence.

Cortex finds the SDK by ordinary resolution from its own location first, which covers a hoisted install and an SDK the consumer installed (that one wins), then through the alias package's location, which covers layouts that keep a dependency's dependencies private: npm's `nested` and `linked` install strategies, and pnpm. Only the launcher loads the SDK, through a dynamic import. npm 11 records the variant and the SDK in a lockfile written on any OS, so `npm ci` on Windows installs them; if a lockfile from another OS lacks them (npm/cli#4828 and #8320 report this for some versions and layouts), `npm install` on Windows repairs it. Its Windows binaries carry Microsoft Authenticode signatures, and Cortex ships no native binary of its own.

**Child-process lifetime.** MXC kills remaining descendants when the foreground process exits. Cortex's background Bash tasks keep the launcher alive, so they keep working. A detached server started inside a foreground command (`Start-Process`, `start`) dies when that command returns. This differs from macOS and Linux. Cortex pipes stdio and does not use MXC's PTY mode.

**Cortex Code default.** Windows stays opt-in (`off`) until the validation checklist in the [Windows runbook](./windows-sandbox-build.md) passes on a real Windows 11 host. The old reason for opt-in, an unsigned helper that antivirus flags, no longer applies. After validation the proposed default is `workspace` whenever the MXC probe passes.

**CI.** GitHub's `windows-latest` is Windows Server 2025. MXC documents Windows 11 only, and MXC's own hosted-runner jobs skip real sandbox tests, so the `windows` job there runs the MXC unit suites against a fake SDK and installs the staged packages for real. The `windows-11-arm` job (Windows 11 25H2 on ARM64, pushes to `main` and manual runs only) installs the pinned SDK, runs the provider's probe, and, when the probe reports BaseContainer, runs the real-host checklist as an integration suite. Whether PSEC is enabled on that image is decided by each run's probe; when it is not, the job passes on packaging alone and says, in a warning and in its summary, that Windows containment was not validated. See the [Windows runbook](./windows-sandbox-build.md).

## Network flow

Cortex checks explicit denied domains first. Restricted policy denies every host. Workspace policy permits seeded registries and configured domains; unknown hosts reach the optional `resolveNetworkAccess` callback and otherwise are denied. Session grants cover shell traffic and WebFetch. Trusted policy allows network traffic subject to explicit deny rules.

The managed session automatically wires shell requests through the same resolver as WebFetch. In duplex mode this includes the permission broker, so a callback returning `ask` reaches the conversation. A consumer adopting managed setup does not call `getNetworkAccessResolver()` to finish construction.

## Coverage and limits

Bash, Grep, skill shell markers (`` !`cmd` ``), and framework-owned stdio MCP subprocesses use the shared provider. Built-in file tools receive path checks before execution, even without a consumer permission callback. Symlink targets and not-yet-existing paths are resolved through their existing ancestors. These checks supplement the OS boundary; in-process checks are not a filesystem isolation mechanism for the entire Node process.

Custom tools, skill script markers (`!{script: ...}`, which run in-process), direct consumer subprocesses, remote MCP servers, and host-side network clients do not become contained merely because the agent has a sandbox. Custom tools must honor policy or use an isolated execution path. Glob checks its requested search root; it does not hide every denied descendant name from directory listings. Read denial applies when contents are opened by the built-in Read tool or the OS-contained subprocess.

macOS/Linux network control is proxy-oriented, so arbitrary raw socket protocols are not a general supported egress interface. On Windows, MXC denies direct non-loopback egress at the OS level, so only proxy-aware HTTP(S) clients reach the network. Loopback access and OS-required paths retain the backend's documented exceptions.

Tests cover policy, denials, credential scrubbing, managed cleanup and transitions, in-process file gates, platform adapters, and real macOS containment. The two-root integration test proves simultaneous worker isolation and surviving-agent operation after teardown. The MXC backend's tests run the policy mapping, the provider against a faked host boundary, the launcher entry point against a fake SDK, and the real host-side proxy on any platform. Real MXC containment needs a Windows 11 host with PSEC; the runbook lists what remains unverified.
