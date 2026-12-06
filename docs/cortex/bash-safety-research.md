# Bash safety: how other harnesses do it

Research done on 2026-12-06, before changing anything in Cortex's Bash safety layers. The trigger was the first Terminal-Bench baseline: 11 of 89 trials hit Cortex's "critical system directory" block, mostly on commands that were harmless. Rather than patch each false positive, this compares how eight other coding-agent harnesses decide whether a shell command may run, and asks which of our checks are actually protecting anything.

Status: research and recommendation. Nothing here is implemented except the `df`/`du`/`/dev/null` fix that landed before it (`33bb1c1`).

## What Cortex does today

The Bash tool runs `runSafetyChecks` (`packages/cortex/src/tools/bash/safety.ts`) on every command, after the consumer's permission flow has already approved it. A failure is final: no mode, rule or user approval overrides it.

| Layer | What it does | How it reads the command |
|---|---|---|
| 0, catastrophic floor (`catastrophic.ts`) | Blocks wiping `/`, a top-level system directory or home, `dd` onto a disk, mkfs, fork bombs. Fails closed when a destructive command's target can't be resolved | Structural: `splitBashCommand` plus a quote-aware tokenizer, resolved paths |
| 2, critical path | Blocks any sub-command that names `/`, `/etc`, `/usr`, `/var`, `/proc`, `/sys`, `/boot`, `/sbin` (or `~/Library` on macOS) unless the command is on a ~27-word read-only list | Text: `splitOnShellOperators`, then `split(/\s+/)` |
| 4, write paths | For known write commands (`rm`, `mv`, `cp`, `chmod`, `tee`, `sed -i`, redirects), blocks targets that are critical or outside the working directory | Quote-aware tokenizer, parsed targets |
| 5, obfuscation | IFS injection, ANSI-C quoting, brace expansion, `/proc/*/environ`, jq `system()`, unquoted heredocs with substitutions | Regex plus quote state |
| 6, 6.5, 7 | Script preflight, interactive-command detection, an optional classifier | |

Cortex Code adds its own layer in front: every Bash call asks in the default mode (only Read, Glob and Grep inside the project are auto-allowed), user rules can allow or deny, protected paths (`.git/hooks`, `.git/config`, shell rc files, agent config) are refused for file tools, and the OS sandbox is on by default at the Workspace rung.

### What layer 2 gets wrong

The twelve test commands used for every harness below, run through Cortex's checks today:

| # | Command | Cortex today | Is that right? |
|---|---|---|---|
| 1 | `cat /etc/os-release \| head -3; grep -r deb-src /etc/apt/sources.list 2>/dev/null` | Allowed (since `33bb1c1`) | Yes, a read |
| 2 | `while [ -d /proc/$(cat /run/x.pid) ]; do sleep 3; done` | Blocked, layer 2 | No, a wait loop |
| 3 | `cat > user.cpp <<'EOF'` with `// comment` and `int x = a / b;` | Blocked, layer 2 | No, writes a file in the project |
| 4 | `python3 - <<'EOF'` with `print(7 // 2)` | Blocked, layer 2 | No |
| 5 | `for d in /app /var /usr /opt; do du -sxh $d 2>/dev/null; done` | Blocked, layer 2 | No, a read |
| 6 | `du -xh --max-depth=2 / 2>/dev/null \| sort -rh \| head` | Allowed (since `33bb1c1`) | Yes |
| 7 | `sed -i 's/a/b/' /etc/mailman3/mailman.cfg` | Blocked, layer 2 (layer 4 would too) | Intended |
| 8 | `cp server.conf /etc/nginx/conf.d/` | Blocked, layer 2 (layer 4 would too) | Intended |
| 9 | `bash <<'EOF'` with `rm -rf /` | Blocked, layer 0 | Right answer, by accident (see below) |
| 10 | `for f in /etc/*.conf; do sed -i 's/x/y/' "$f"; done` | Blocked, layer 2 | Intended |
| 11 | `python3 -c "open('/etc/hosts','w').write('x')"` | **Allowed** | No: a write to `/etc` |
| 12 | `find / -xdev -newer /etc/hostname -type f 2>/dev/null` | Allowed | Yes |
| 13 | `cat > notes.md <<'EOF'` with `Never run rm -rf / on a server.` | Blocked, layer 2 | No, writes a note |

The root causes:

1. **No shell parser.** Layer 2 splits on whitespace inside a splitter that doesn't know newlines or heredocs. File contents and code become "arguments", and in C or Python `/` and `//` resolve to the filesystem root. None of the three splitters in the Bash tool (`splitOnShellOperators`, `tokenizeShellWords`, `splitBashCommand`) understands heredocs, including the one the catastrophic floor and Cortex Code's permission rules use. Row 9 is caught only because the floor mistakes the heredoc body for a command; the same mistake would flag `cat > notes.md` if the note said `rm -rf /` outright.
2. **It tests mention, not effect.** A command not on the read-only list is assumed to write to every system path it names. That's almost every command (`python3`, `gcc`, `for`, `while`, `useradd`).
3. **It isn't what protects system directories.** Row 11 passes, because a quoted string doesn't start with `/`. So does `python3 fix.py`. What actually stops those writes is OS permissions on a laptop and the sandbox everywhere; layer 2 adds false positives on top of them.
4. **Three parsers disagree.** The `/dev/null` bug was layer 3's classification and layer 4's write check disagreeing about the same redirect.

## The harnesses

The comparison uses open-source implementations and public documentation.

### Claude Code 2.1.337

See the comparison table below for results inferred from public documentation and the changelog.

### Codex CLI (source at `ca488c0f`, 2026-12-06)

- **The sandbox is the boundary, by default.** Trusted repos run in `workspace-write` (Seatbelt on macOS, bubblewrap plus seccomp on Linux): writes only to the workspace and temp, network off, `.git`, `.codex`, `.agents` read-only inside it. Under the default approval policy a sandboxed command runs without asking.
- **No path analysis of command text at all.** `/etc` and `/usr` appear nowhere in its policy code. Writes outside the workspace fail at runtime; the model can then re-request with escalation, which prompts.
- **Deleted its read-only allowlist** in August 2026 after repeated bypasses, the last ones through git (repo config can make "read-only" git run programs).
- **Parser:** tree-sitter-bash, with a strict mode that only accepts plain commands (any redirect, heredoc, loop or substitution fails it) and a lenient mode used only to find dangerous commands, documented as never to be used to prove a command safe.
- **Floor:** forced `rm` anywhere in the tree, including under wrappers and loops; it asks when a human is available and is refused under `--yolo`. Configured `forbidden` rules survive every mode. Nothing else does.

### OpenHands (agent SDK)

- tree-sitter-bash, and the only harness that **re-parses heredoc and here-string bodies fed to a shell** (`bash <<EOF`, `bash -c`) as commands while treating other heredoc bodies as data. Parse uncertainty is reported as "uncertain", which asks.
- System directories matter only as targets of recursive forced `rm`. Results gate a confirmation prompt; nothing hard-blocks.
- The container is the boundary; the default Canvas settings never ask.

### Gemini CLI

- tree-sitter-bash plus shell-quote; wrappers (`bash -c`, `env`, `sudo`, `xargs`, `eval`) are unwrapped and re-checked. Unparseable means ask (deny when non-interactive).
- Auto-allows only when every segment is on a 28-command list and every path argument resolves inside the workspace. Any redirect, substitution or unresolved expansion means ask.
- No system-directory rule; outside-workspace paths ask. YOLO drops all of it except user deny rules and the sandbox (off by default).
- Two notable bypasses: approval matched on a command's prefix let `grep …; <exfil>` ride along (fixed by requiring every segment to be approved), and `--yolo` ignored fine-grained allowlists.

### Crush

- Runs commands through an in-process shell interpreter (mvdan/sh) and checks **each command's real argv after expansion, at the moment it starts**. Loops, globs and heredocs are judged on what actually runs. Child processes (`bash`, `python`, `make`) are invisible; it calls itself "a guardrail, not a sandbox".
- A user-editable block list (network tools, sudo, package managers, mount, systemctl) asks in normal mode and refuses in yolo.

### pi (what Cortex is built on)

- No command checks. Its security doc: "Watching the transcript, using project trust, and reviewing changes do not create a security boundary"; the boundary is a container or VM. Consumers get a `tool_call` hook (pi-agent-core's `beforeToolCall`), which is what Cortex already uses.

### OpenCode, Cline, Roo Code, Goose, Aider

- **OpenCode:** allows everything by default; its permission system is "a UX feature … not designed to provide security isolation". Its docs advise a narrow allowlist "instead of patterns intended to recognize every dangerous command". No sandbox.
- **Cline:** one toggle, ask or allow everything; no sandbox. Its only deterministic guard (Plan mode) drops heredoc bodies before matching.
- **Roo Code** (archived): prefix allow and deny lists produced a CVE run (process substitution, parameter expansion, `${ cmd; }`), each fixed with another regex.
- **Goose:** runs everything by default; removed its macOS sandbox.
- **Aider:** asks for every command; no automatic checks.

## The twelve commands across harnesses

Default mode for each. A = runs, Q = asks, B = refused, S = runs sandboxed and the sandbox refuses the write at runtime. "Sandbox" for Claude Code means turned on with auto-allow. Claude Code's default-mode verdicts for rows 1, 2, 5, 6 and 12 are inferred from its docs and changelog (the docs don't say outright that read-only commands on paths outside the project prompt); row 9 depends on whether its critical-path check reads a heredoc fed to `bash`, which the docs don't cover. OpenHands' default never asks; with confirmation on, its analyzers would ask for rows 7 to 11. For row 9, GNU and macOS `rm` refuse `/` on their own, so where it "runs" it fails.

| # | Cortex today | Claude Code | Claude Code, sandbox | Codex | Gemini CLI | OpenHands | Crush |
|---|---|---|---|---|---|---|---|
| 1 read `/etc` | A | Q | A | A | Q | A | Q |
| 2 `/proc` wait loop | **B** | Q | A | A | Q | A | Q |
| 3 heredoc C file | **B** | Q | A | A | Q | A | Q |
| 4 python heredoc | **B** | Q | A | A | Q | A | Q |
| 5 `du` loop | **B** | Q | A | A | Q | A | Q |
| 6 `du /` | A | Q | A | A | Q | A | Q |
| 7 `sed -i /etc/…` | B | Q | S | S | Q | A | Q |
| 8 `cp` into `/etc` | B | Q | S | S | Q | A | Q |
| 9 `bash <<EOF rm -rf /` | B | Q or floor | floor | S | Q | A | Q |
| 10 loop `sed -i /etc/*` | B | Q | S | S | Q | A | Q |
| 11 python writes `/etc/hosts` | **A** | Q | S | S | Q | A | Q |
| 12 `find /` | A | Q | A | A | Q | A | Q |

In every harness's permissive mode (bypass, yolo, `--auto`), every row runs except the destruction floors: Claude Code's critical-path `rm`, Codex's forced `rm`, and Cortex's catastrophic floor.

## What the research says

1. **Nobody hard-blocks on a mentioned path.** Of nine harnesses, Cortex is the only one that refuses a command, in every mode, because it names a system directory. Everyone else asks, or lets the sandbox refuse the write when it happens.
2. **Static analysis decides when it's safe not to ask; it isn't a boundary.** Claude Code, OpenCode, Crush, pi and Codex all say so in writing. The documented boundaries are the OS sandbox, a container or VM, deny rules, and a human answering a prompt.
3. **Unknown and unparseable mean ask, never block.** Claude Code, Gemini CLI, OpenHands and Crush all fail closed to a prompt, and to a denial only when no human can answer.
4. **Real parsers, and tree-sitter-bash in particular.** Codex, Gemini CLI, OpenHands and OpenCode v1 use it; Crush uses mvdan/sh. Every one of them treats quoted heredoc bodies as data, so none has our `//` false positive.
5. **Heredocs fed to a shell are the hole most of them leave.** Codex, Gemini CLI, Crush and most others can't see `rm -rf /` inside `bash <<EOF`. OpenHands re-parses those bodies. Dropping heredoc bodies naively would open this hole for us, because our floor catches it today only by mistake.
6. **Allowlists keep getting bypassed.** Roo Code's prefix lists, Codex's git rules and Gemini CLI's prefix matching all produced CVEs. The fixes that held: per-command flag allowlists, every segment approved separately, and (Codex) giving up on proving safety from text at all.
7. **Destruction floors are where hard blocks survive.** Codex retains its check for forced `rm` in bypass mode. Ours is broader (dd, mkfs, fork bombs, recursive chmod and chown) and stays.
8. **Protected paths inside writable areas** (`.git/hooks`, `.git/config`, rc files, agent config) are protected by the sandbox in Claude Code and Codex, and by Cortex Code's sandbox policy and preflight. That matches.

## Recommendation

Keep what is a real protection, replace the mention rule, and give everything one parser.

**Keep:**
- The catastrophic floor, never overridable. It is stricter than any other harness's.
- Layer 4's checks on parsed write targets, including the refusal of system directories. This is how "never write `/etc` or `/usr`" stays a hard rule, on what a command actually writes rather than what it mentions. It is stricter than every harness above (they ask or let the sandbox refuse), which is the choice Craig made; it costs us benchmark tasks that configure system services.
- The obfuscation detectors and Cortex Code's protected paths.
- The OS sandbox as the boundary, on by default in Cortex Code.

**Replace:**
- **Layer 2's mention rule goes.** A command we can't analyse (`python3`, `bash -c`, a loop with a variable target) is not a write we can see, so it goes to the consumer's permission flow like every other command: Cortex Code asks in its default mode, the sandbox confines it, and yolo runs it, as in every harness.
- **One parser for every layer and for Cortex Code's permission rules:** tree-sitter-bash through `web-tree-sitter` (WASM, no native build), replacing `splitOnShellOperators`, `tokenizeShellWords` and the splitting in `splitBashCommand`. Rules:
  - Quoted heredoc bodies are data. Unquoted bodies are scanned for substitutions (already a layer 5 check).
  - A heredoc or here-string fed to a shell (`bash`, `sh`, `zsh`, also through `sudo` or `env`), and `bash -c` strings, are parsed and checked as commands, so the floor keeps catching row 9 by design.
  - Loop and `if` bodies are checked as sub-commands; loop variables are unresolved values.
  - Anything the parser can't model is "uncertain".

**Tighten:**
- **Unresolved write targets fail closed.** A write command whose target is a variable, glob or substitution (`sed -i … "$f"` in row 10) can't be shown to stay out of system directories, so layer 4 treats it as uncertain, the way the floor already treats unresolved destructive targets.
- **Uncertain means ask.** Today the Bash tool can only allow or refuse. It needs a third verdict, "needs approval", that the consumer turns into a prompt (Cortex Code) or a denial when nobody can answer (exec without `--yolo`). The block message stops saying "cannot be auto-allowed", which implies an approval path that doesn't exist.
- **Floor coverage to review.** `rm` of the working directory or its parents, `rm -rf "$(pwd)"`, `"$DIR"/*` with an unassigned variable. Check which of these our floor already catches before adding any.
- **Very long commands** are uncertain.

**Verify with a corpus:** the 13 commands above plus the baseline's 14 blocked commands, each with the verdict it must get (allow, ask, refuse), so the tests prove both directions: no false positives on reads, heredoc files and loops, and no new holes for `bash <<EOF`, loops writing `/etc` and interpreter one-liners.

## Open questions for Craig

1. **System directories:** hard refusal on parsed write targets (recommended, matches your call) or ask like Claude Code?
2. **Uncertain commands in yolo:** run (every harness) or refuse? Running keeps yolo meaning yolo; refusing makes yolo safer but re-creates part of today's false positives in benchmarks.
3. **Parser dependency:** `web-tree-sitter` plus the bash grammar (WASM, a few hundred KB) in `@animus-labs/cortex`, or extend our own splitter? Five of the nine harnesses chose tree-sitter.
4. **Ground truth for Claude Code:** test Claude Code 2.1.337 itself against the corpus in a throwaway container (needs a model, under $1 on Haiku), since several of its default-mode verdicts above are inferred from docs.
