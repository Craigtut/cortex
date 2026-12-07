# Bash Tool

Execute shell commands in the host environment. Cross-platform: bash on macOS and Linux, PowerShell on Windows.

## Parameters

| Parameter | Type | Required | Description |
|-----------|------|:--------:|-------------|
| `command` | string | Yes | The shell command to execute |
| `timeout` | number | No | Timeout in milliseconds. Default: 120000 (2 min). Max: 600000 (10 min). |
| `description` | string | No | Human-readable explanation of the command. Shown in permission UI and used for auto-approval pattern matching. |
| `background` | boolean | No | Run the command in the background immediately. Default: false. |
| `escalateOutsideSandbox` | boolean | No | Request to run this one command outside the OS sandbox, after a sandbox denial. Requires human approval through the permission layer; see [Sandbox escalation](#sandbox-escalation). Default: false. |

## Sandbox escalation

When a `SandboxProvider` is configured (`BashToolConfig.sandbox`), every spawn is wrapped in the OS boundary. If a command fails because the sandbox blocked it, the tool appends a best-effort denial note to the result (via the provider's `classifyFailure`; precise on macOS, heuristic on Linux) telling the model the failure may be a sandbox denial and that escalation exists.

The model may then re-issue the command with `escalateOutsideSandbox: true`. That call reaches the consumer's `resolvePermission` under the synthetic name `BASH_ESCALATION_PERMISSION_NAME` (`Bash(escalate)`) instead of `Bash`, so plain-Bash rules and auto-approve paths never silently authorize it and the consumer can show a distinct "run outside the sandbox?" prompt. Only if approved does the tool skip `wrapSpawn` for that one command; the sandbox stays on for everything else, and nothing persists.

Fail-closed invariants:

- Without a permission gate in front of the tool (`BashToolConfig.permissionGated` is set by `AgentLoop` only when `resolvePermission` is configured), an escalation request is refused outright.
- The catastrophic command floor (Layer 0) still blocks an approved escalation; a catastrophic command can never leave the sandbox.
- Without a sandbox provider the flag is ignored (there is no boundary to exit).

## Returns

**`content`** (sent to the LLM):
- Stdout (full output as produced by the command)
- stderr if non-empty
- Exit code and timeout/interrupt status
- For backgrounded commands: a task ID for polling via the TaskOutput tool

Oversized output is handled by the agent's [tool result persistence interceptor](../tool-result-persistence.md), which bookends large results and (when configured) persists the full content to disk. Bash itself no longer truncates.

**`details`** (sent to UI/logs only):
- Full stdout and stderr (always untruncated; not sent to the LLM)
- Exit code
- Duration
- Whether the command was interrupted/timed out/backgrounded
- Final working directory

## Shell Selection

### Platform-Native Shells

Each platform uses its native shell. No external dependencies required.

**macOS and Linux:** the tool runs bash.
1. If `$SHELL` is bash (or `sh`, `dash`, `ash`) and is listed in `/etc/shells`, use it
2. Otherwise `/bin/bash`, then `/bin/sh`
3. Args: `["-c"]`

A login shell that is not bash (zsh, fish) is passed over. The command safety checks read a command the way bash does, and what they read has to be what runs: zsh gives some of the same text another meaning (a glob qualifier such as `*(e:'…':)` runs code). Nothing in the user's environment is lost by this. `PATH` and every other variable are inherited from the process, and a shell started with `-c` reads no interactive startup files under either shell.

**Windows:**
1. Discover PowerShell 7 (`pwsh.exe`): check absolute directories on `PATH`, then `ProgramW6432` and `ProgramFiles` under `PowerShell\7`, then `C:\Program Files\PowerShell\7`.
2. Fall back to Windows PowerShell 5.1 under `%SystemRoot%\System32\WindowsPowerShell\v1.0`, then `powershell.exe` on `PATH`. A 32-bit Node process first checks `%SystemRoot%\Sysnative` for native PowerShell. Paths are normalized before execution.
3. PowerShell 7 is preferred because PS 5.1 lacks `&&` operator support
4. Args: `["-NoProfile", "-NonInteractive", "-Command"]`

**User override:** `AgentLoopConfig.bash.shellPath` lets a consumer specify a custom shell binary for edge cases (Git Bash, WSL, a specific bash). When set, it takes precedence over the discovery chain above. A shell that is not bash or a POSIX `sh` still runs, but the assessment's read-only proof is withheld for it; pass the same path as `shell` to `assessBashCommand`.

### Shell Trust Validation (Unix)

On macOS/Linux, the `$SHELL` value is validated against `/etc/shells`. If the shell is not in that file, fall back to `/bin/bash`, then `/bin/sh`. This prevents a compromised `$SHELL` env var from redirecting execution to a malicious binary.

## Execution Model

### Working Directory Tracking

The tool tracks the working directory across calls within a single agentic loop.

**Mechanism:** After each command, the tool appends a directory capture suffix:
- Unix: `; echo "___CWD___"; pwd`
- PowerShell: `; Write-Output "___CWD___"; (Get-Location).Path`

The actual suffix captures the command's exit status before printing the marker. PowerShell captures both `$?` and `$LASTEXITCODE` so failed cmdlets and native programs report failures. The directory is emitted as a plain string, without PowerShell's table formatting.

The tool parses the marker from stdout, extracts the final working directory, and stores it. The next bash call uses this as the `cwd` option for `child_process.spawn`. The marker and directory output are stripped from the content returned to the model.

**Default directory:** The consumer-configured workspace directory (default: `data/workspace/`). This is where the agent starts on first use.

**Loop boundary:** Working directory resets to the default when a new agentic loop starts (new tick). It persists across multiple bash calls within the same loop.

**Shell state:** Each call spawns a new shell process. Shell state (env vars, aliases, functions) does NOT persist between calls. Only the working directory persists via the tracking mechanism.

### Background Execution

Long-running commands should not block the agent. Pi-agent-core executes tools sequentially, so a stuck command blocks all subsequent tool calls.

**Explicit background:** The model sets `background: true`. The command runs asynchronously. The tool returns immediately with a task ID.

**Auto-yield:** If a command runs longer than a configurable threshold (default: 10 seconds), it auto-backgrounds. The agent receives the output accumulated so far plus a task ID. The threshold is configurable via `AgentLoopConfig.bash.autoYieldThreshold` (milliseconds).

**Polling backgrounded processes:** The agent uses the **TaskOutput** tool (a separate companion tool, automatically registered alongside Bash) to interact with backgrounded processes:
- `poll`: Get the latest output and status (running/completed/failed)
- `send`: Send input to the process stdin (e.g., answering a prompt)
- `kill`: Send a signal to the process (SIGINT for Ctrl+C, SIGTERM, SIGKILL)

**Completion notification:** When a backgrounded process exits, the Bash tool fires an `onBackgroundTaskComplete(taskId)` callback. The agent wires this into the same background-completion pipeline used by background sub-agents: if the agent is mid-loop the completion is queued and delivered when the loop ends (drained in `prompt()`'s `finally`); if the agent is idle it re-enters `prompt()` immediately with the command's exit code and output. The agent does not need to poll repeatedly.

To avoid delivering the same result twice, each task carries a `notified` flag. A TaskOutput `poll` that returns a terminal status, or a `kill`, sets it, which suppresses the wake-up the agent would otherwise receive for that task.

To wait for an external condition, background a single command that blocks until the condition holds (a polling loop with `sleep`, or e.g. `gh run watch <id> --exit-status`) rather than re-running a quick check. The wait then happens inside one shell process and the agent is woken exactly once, instead of looping.

### Process Tree Cleanup

When a command is killed (timeout, abort, explicit kill), all child processes must be cleaned up:

- **Unix:** Spawn with `detached: true` so the command runs in its own process group. On kill, send `SIGKILL` to the process group via `kill(-pid, SIGKILL)`.
- **Windows:** Use `taskkill /F /T /PID <pid>` to force-kill the entire process tree.

On agent abort (the entire agentic loop is cancelled), all running bash processes (foreground and background) are killed.

### Output Handling

- Bash no longer self-truncates. Output flows untouched to the agent's [tool result persistence interceptor](../tool-result-persistence.md), which bookends and (optionally) persists oversized results.
- Full output is always preserved in `details` (sent to UI/logs only, never to the LLM).
- Uses pi-agent-core's native `AgentToolResult<T>` split.
- Binary output is sanitized: control characters (except tab/newline/CR), surrogate pairs, and format characters are stripped.

### Output Encoding

- **Unix:** Force UTF-8 encoding on stdout/stderr streams via `spawn` options or `.setEncoding('utf8')`. Unix systems almost universally use UTF-8.
- **Windows PowerShell:** Prefix each command with `$OutputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8;` to force UTF-8 output regardless of the system's default code page.
- Non-UTF-8 bytes that cannot be decoded are replaced with the Unicode replacement character (U+FFFD) rather than throwing.

### Error Handling

| Condition | Behavior |
|-----------|----------|
| Shell binary not found | Return error in `content`: "Shell not found: {path}. Configure a custom shell in settings." |
| Command not found (exit 127) | Return stdout/stderr as normal. The exit code tells the model the command wasn't found. |
| Permission denied (exit 126) | Return stdout/stderr as normal. The model can adjust (e.g., suggest `chmod` or try a different approach). |
| Timeout exceeded | Kill the process tree. Return output accumulated so far plus: "Command timed out after {timeout}ms." |
| Blocked by safety layer | Return error in `content` with the specific block reason (e.g., "Blocked: sed would write to the system directory path '/etc/hosts'."). Do NOT execute the command. |
| Blocked by permission gate | Return the permission gate's denial message. The consumer's `beforeToolCall` hook handled this. |
| Spawn failure (ENOMEM, etc.) | Return error in `content`: "Failed to execute command: {error.message}" |

## Safety Architecture

Safety is implemented in seven security layers plus a UX gate (Layer 6.5) that catches interactive commands before they burn the timeout budget. All layers ship in the foundation phase except kernel-level sandboxing.

### Layer 1: Environment Variable Security

Before spawning any command, build the child process environment by inheriting `process.env` and stripping dangerous variables. The child gets everything the parent has, minus known-dangerous keys.

**Blocked variables (stripped entirely):**

| Category | Variables |
|----------|----------|
| Runtime loaders | `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONHOME`, `PERL5LIB`, `PERL5OPT`, `RUBYLIB`, `RUBYOPT` |
| Shell startup injection | `BASH_ENV`, `ENV`, `SHELLOPTS`, `PS4`, `IFS`, `PROMPT_COMMAND`, `ZDOTDIR` |
| Library injection | `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH`, all `LD_*` and `DYLD_*` prefixes, `BASH_FUNC_*` prefixes |
| Git execution | `GIT_EXTERNAL_DIFF`, `GIT_EXEC_PATH`, `GIT_SSH_COMMAND` |
| Security-sensitive | `SSLKEYLOGFILE`, `GCONV_PATH`, `OPENSSL_CONF`, `CURL_HOME`, `WGETRC` |

**Always rejected overrides:** `PATH` and `HOME` overrides from tool parameters are rejected to prevent binary hijacking and profile redirection. The child inherits the parent's `PATH` and `HOME` as-is.

**Context marker:** `CORTEX_SHELL=exec` is set in the child environment so shell profiles can detect they are running inside the cortex bash tool.

### Layer 2: Command assessment (macOS and Linux)

The command is parsed (tree-sitter-bash, `src/tools/bash/parse/`) and assessed (`src/tools/bash/assess/`). The assessment follows `cd`, simple variables, loops, wrappers such as `sudo` and `env`, links, and scripts handed to a shell (`bash -c '...'`, `$SHELL -c '...'`, a heredoc on a shell's stdin, `find -exec sh -c '...'`, a literal `echo '...' | sh`, `trap '...' EXIT`). It reads through `busybox`, `watch`, `strace`, `parallel`, `flock` and `chroot` as it does `sudo`, reads a heredoc as a script when the same command writes it to a file and then runs that file, and on macOS reads command names without regard to case. It reports two things.

**A refusal.** Final in every mode, with no approval path:

- Anything on the catastrophic floor (Layer 0).
- A parsed write into a system directory: `/etc`, `/usr`, `/bin`, `/sbin`, `/lib*`, `/boot`, `/efi`, `/sys`, `/proc`, `/dev`, `/var`, `/run`, `/root` (unless it is the user's own home), and on macOS `/System`, `/Library`, `/cores`. Carve-outs that are ordinary places to write: `/usr/local`, `/var/www`, `/var/opt`, `/var/local`, `/run/user`, the temp directories (`/tmp`, `/var/tmp`, `/dev/shm`, `/var/folders`), and devices that discard or echo output (`/dev/null`, `/dev/stderr`). A project checked out below a system directory (`/usr/src/app`) is still the project.

- A recursive delete of the whole home directory, however it is spelled: `mv ~ /tmp/x`, `git clean -fdx` run there, `rsync -a --delete empty/ ~/`.

A command that only reads or mentions a system directory is not refused: `cp /etc/hosts ./hosts.bak`, `du -sh /usr`, a heredoc whose text contains `/etc`.

**Concerns.** Facts for whoever approves the command. They are not refusals.

| Concern | Example | Who may approve |
|---|---|---|
| `write-outside-project` | `cp a.txt ../other/`, `echo x >> ~/.zshrc` | A person or a classifier |
| `unresolved-write-target` | `echo x > "$OUT/file"` | A person or a classifier |
| `link-outside-project` | `ln -s /etc/nginx conf` | A person or a classifier |
| `elevated` | `sudo apt-get install nginx` | A person or a classifier |
| `uncertain` | a syntax error, `curl ... \| sh`, `curl ... \| python3`, `bash -c "$CMD"`, `source <(...)`, a file the command downloads and then runs | A person or a classifier |
| `destructive-unresolved-target` | `rm -rf "$X/build/cache"` | A person or a classifier. A person only when the worst case is a protected directory (`rm -rf "$DIR"`, `rm -rf "$X"/*`) |
| `sensitive-write` | `echo … >> ~/.zshrc`, `cp hook .git/hooks/pre-commit`, `cp tasks.json .vscode/tasks.json`, `crontab jobs.txt`, `cp tool .venv/bin/ls` (a folder on `PATH`), `sub/.git/config` of a nested repository | A person or a classifier (the consumer decides which, by mode) |
| `credential-access` | `cat ~/.ssh/id_rsa`, `tar czf out.tgz ~/.aws`, `curl -d @~/.netrc …` | A person or a classifier (the consumer decides which, by mode) |
| `deletes-project` | `rm -rf .`, `find . -delete`, `git clean -fdx` at the project root, `mv * /tmp/`, `rm -rf ~/Documents` | A person only |

No concerns means these checks found nothing. It does not mean the command is safe: a program can do anything once it runs, and containing that is the sandbox's job. `tests/unit/tools/danger/posix-corpus.ts` lists the dangerous commands these checks must catch, and, separately, the ones they deliberately leave to a classifier, a person and the sandbox (a program in another language, a script already on disk, `git push --force`, `kill -9 -1`).

**A read-only proof.** `readOnly: true` means the command is proven to do nothing but read, inside the project and temp folders, so a consumer can run it without anyone judging it. It is an allowlist, and every doubt answers "not proven" (`src/tools/bash/assess/read-only.ts`):

- Every program is one known not to write a file or run another program, in a form that keeps it so: `ls`, `cat`, `grep`, `head`, `wc`, `rg` without `--pre`, `find` without `-exec` or `-delete`, `sort` without `-o`, `sed -n '1,20p'` and nothing else of `sed`, `git status`, `log`, `diff`, `show`, `blame` and the listing forms of `branch`, `tag`, `remote`, `config`, `stash`. Git is refused with `-c`, `-C`, `--git-dir`, `--output`, `--ext-diff`, `--textconv`.
- No file is written (`> /dev/null` aside), no variable is set, no function is defined, nothing is handed to another shell or to `xargs`.
- Every path it names is inside the project roots or a temp folder, as written. A parent folder (`..`), a home path outside the project, an absolute path elsewhere, a pattern that could match `..` (`.*`), and any value not known here (`$FILE`, `$(…)`) are all "not proven". A loop variable over relative words is the one expansion accepted.
- The command carries no refusal and no concern, and the shell that runs it is bash or a POSIX `sh`.

`readOnly` false or absent is not a finding against the command. `npm test` is not proven, and neither is `cat /etc/hosts`; someone judges them as before. What the proof assumes: the programs on `PATH` are the real ones and the repository's git configuration is trusted. A write to either is a `sensitive-write`. Paths are compared as written, so a link inside the project that points outside it is followed by the program, not by the proof.

**Who judges the concerns.** The consumer does, in `resolvePermission`: call `assessBashCommand(command, { cwd, projectRoots })`, decide who approves what it reports, and set `bash.concernsGated: true` in the loop config. The Bash tool then blocks only refusals. Without `concernsGated` nothing can judge a concern, so the tool refuses the ones that need a judge: every person-only concern, `write-outside-project`, `link-outside-project`, `destructive-unresolved-target`, `sensitive-write` and `credential-access`. The other concerns do not block on their own. `bash.projectRoots` names project roots beyond the working directory.

**The commands in a script.** A consumer with its own allow and deny rules needs to know every command a script would run, not only the first. `listShellCommands(command)` returns them from the same parse: each stage of a pipeline and each side of `&&`, and the commands inside substitutions, loops, branches, function bodies and text handed to another shell (`bash -c '…'`, `eval`, a heredoc on a shell's stdin). Each entry has the command as written (`source`), its program and arguments without the assignments in front (`words`), what a wrapper such as `sudo` or `timeout` hands control to (`wraps`), and the files its output is redirected into, its groups' redirects included (`writes`). `complete: false` means part of the script could not be read, so the list may be missing commands: a deny rule can still act on what is listed, and an allow rule should not approve the script. On Windows it reads the script as PowerShell, and the cmd and PowerShell text it hands on, so the same list exists there; `$null` and `NUL` count as discarded output. It returns `null` only when the parser cannot be loaded. It reports syntax only and makes no claim about what a command does.

### Layer 2 on Windows: command assessment, with the older path checks

Windows commands are PowerShell. A PowerShell front end (tree-sitter-powershell, `src/tools/bash/parse/parse-powershell.ts`) reads them into the same structure the bash parser produces, and the same assessment judges them with Windows rules (`windows-rules.ts`, `windows-paths.ts`, `windows-write-targets.ts` and `cmdlets.ts` in `src/tools/bash/assess/`). The refusals, the concerns and who may approve each are the ones described above.

**What is read exactly.** A deliberately small subset:

- Statement lists and pipelines: `;`, newlines, `|`, `&&`, `||`, a trailing `&`.
- A command with a literal name, including through the call operator (`& 'C:\Program Files\Git\bin\git.exe' status`) and dot-sourcing of a named file.
- Arguments that are bare words, plain decimal numbers, single-quoted strings, and double-quoted strings whose only expansions are simple variable references. A backtick before an ordinary character is that character (``Remove-`Item``). A backtick that names a control character (`` `t ``, `` `n ``) is not read.
- Parameters: `-Name`, `-Name value`, `-Name:value`, a dash typed as an en dash, and a comma list (`a, b`) as one argument holding several values.
- References: `~`, `$HOME`, `$PWD`, `$env:NAME`, `$name` and `${name}`, in any letter case. A variable given one plain value earlier in the command is followed.
- Redirects to a literal target: `>`, `>>`, `2>`, `*>`, with or without a space.
- Command text handed to another interpreter, when it is literal: `powershell` and `pwsh` with `-Command`, `-c` or `-EncodedCommand` (decoded), `cmd /c`, `Invoke-Expression`, `Start-Process`. cmd text has its own small reader (`&`, `&&`, `||`, `|`, `%NAME%`, redirects, `rd/s/q`).

**What is reported as `uncertain`.** Everything else, with the reason: script blocks (`ForEach-Object { ... }`, `Where-Object { ... }`), subexpressions, parenthesized commands, method calls and property access, splatting, here-strings, hashtables, `--%`, `if`, loops and functions, an assignment of anything but one plain value, numbers PowerShell rewrites (`1kb`, `0x10`), typographic quotes, and anything the grammar reports as an error. The commands inside are still listed and judged, so `ForEach-Object { Set-Content C:\Windows\x $_ }` is refused. Command text that is not literal (`iex $text`, `iwr ... | iex`, `& $cmd`, `powershell -Command "... $x"`) is uncertain, and so are `bash -c` and `wsl`. A parse counts as complete only when every character of the command belongs to something the reader understood.

The grammar is approximate in places, and those places are uncertain too, though the command is still read as a best guess and judged. The common one: a variable followed directly by a path with no quotes (`Remove-Item $env:TEMP\cache`). Quote it (`"$env:TEMP\cache"`) and it is read exactly.

**Cmdlets** (`cmdlets.ts`). Names and parameters are case-insensitive. Aliases resolve (`rm`, `del`, `erase`, `ri`, `rd` and `rmdir` are `Remove-Item`; likewise `cp`, `mv`, `cd`, `iwr` and the rest), except for a program named with a path or an extension (`curl.exe`). A parameter may be shortened to any prefix that names only one (`-Rec`), and positional parameters are bound in order. `-WhatIf` means nothing is written.

**Write targets** are read from `Remove-Item`, `Set-Content`, `Add-Content`, `Clear-Content`, `Out-File`, `Tee-Object`, `Export-Csv`, `Copy-Item`, `Move-Item`, `Rename-Item`, `New-Item` (a link when `-ItemType` is a link or junction), `mkdir`, `Invoke-WebRequest -OutFile`, `Start-BitsTransfer`, `Expand-Archive`, `Compress-Archive`, `Set-ItemProperty`, `New-ItemProperty`, `Remove-ItemProperty`, `Set-Acl`, `reg`, `robocopy`, `xcopy`, `mklink`, `icacls`, `takeown`, `attrib`, `certutil -urlcache`, `bitsadmin /transfer`, cmd's `del`, `rd`, `copy`, `move`, `ren` and `md`, and redirects. A listing piped into `Remove-Item` reaches the listed directory. Programs that behave the same everywhere (`git`, `tar`, `curl.exe`) use the extractors macOS and Linux use.

**Refused** on Windows, in every mode:

- Anything on the catastrophic floor (Layer 0).
- A parsed write into a system directory: `%SystemRoot%`, `%ProgramFiles%`, `%ProgramFiles(x86)%`, `%ProgramData%`, and the root of a drive itself. They are read from the environment, not assumed to be on `C:`; `AssessContext.windows` overrides them. `%SystemRoot%\Temp` and the user's temp directory are ordinary places to write, and a project checked out below a system directory is still the project.
- A write to the machine's registry: `HKLM`, `HKCR`, `HKU` and `HKCC`, through the `HKLM:` drive, a `Registry::` path or `reg.exe`. Also the machine certificate store (`Cert:\LocalMachine`), `WSMan:` and raw devices (`\\.\PhysicalDrive0`).
- A recursive delete of the whole profile: `Remove-Item ~ -Recurse`, `Remove-Item "$HOME\*" -Recurse`, `Move-Item ~ D:\x`.

Reading any of these is not refused: `Get-Content C:\Windows\System32\drivers\etc\hosts`, `reg query HKLM\SOFTWARE\...`, `Copy-Item "C:\Program Files\Git\etc\gitconfig" .\gitconfig.bak`.

**Concerns** on Windows, by example:

| Concern | Example |
|---|---|
| `write-outside-project` | `Set-Content ..\other\x.txt y`, `Set-Content \\server\share\x y`, `Set-ItemProperty HKCU:\Software\MyApp ...` |
| `unresolved-write-target` | `Set-Content $target x`, a path with an 8.3 short name that cannot be looked up, a relative path after dot-sourcing a script |
| `link-outside-project` | `New-Item -ItemType Junction -Path link -Target C:\Windows`, `cmd /c "mklink /d link C:\Users\u"` |
| `elevated` | `Start-Process ... -Verb RunAs`, `sudo`, `gsudo`, `runas` |
| `uncertain` | the list above, and a file the command downloads and then runs |
| `destructive-unresolved-target` | `Remove-Item -Recurse -Force $target`, `Remove-Item -Recurse C:\PROGRA~1` (both a person only) |
| `sensitive-write` | `Add-Content $PROFILE ...`, a file copied into the Startup folder, the `HKCU:\Software\Microsoft\Windows\CurrentVersion\Run` and `RunOnce` keys, `schtasks /create`, `sc create`, `New-Service`, `setx` |
| `credential-access` | `Get-Content ~\.ssh\id_rsa`, `Copy-Item "$env:USERPROFILE\.aws\credentials" .` |
| `deletes-project` | `Remove-Item . -Recurse`, `rd /s /q .`, `Remove-Item ~\Documents -Recurse`, `Get-ChildItem . \| Remove-Item -Recurse` |

**Paths.** Windows lets one file be spelled many ways, and all of these are brought to one form before a path is judged: either slash, any letter case, the `\\?\` and `\\.\` prefixes, this machine's administrative shares (`\\localhost\C$\Windows`), provider-qualified paths (`FileSystem::C:\x`), trailing dots and spaces, and `file:stream`. `NUL` and `$null` discard output, and so does `/dev/null` written out of habit. An 8.3 short name (`PROGRA~1`) stands for whatever the file system says: on a Windows host it is looked up through the part of the path that exists, and where it cannot be looked up the path is unresolved. A drive PowerShell was given at run time (`Scratch:\x`) is unresolved.

**The older path checks still run.** For now the Bash tool on Windows applies its older checks first (the floor on the raw text, the critical-path rule below, and Layer 4), then the assessment. It refuses whatever either would, so nothing it blocked before is let through. The older rule blocks a command that names one of these and is not classified as a read:

- `C:\Windows`, `C:\Windows\System32`
- `C:\Program Files`, `C:\Program Files (x86)`
- `C:\ProgramData`
- `C:\Users\<user>\AppData`

Block message: "This command would modify a critical system directory. This cannot be auto-allowed."

That rule still refuses some harmless commands that only mention a system directory. It stays until the assessment has been compared with it on a Windows machine. `assessBashCommand` on Windows returns the assessment alone, for a consumer's permission gate. It does not offer the read-only proof there (`readOnly` is absent, since the proof reads bash), and `listShellCommands` still returns null on Windows. On Windows the regex guards of Layer 5 also apply to every command, whatever the parser read.

**What Windows still does not catch** is listed by reason in `tests/unit/tools/danger/windows-corpus.ts` (`WINDOWS_PENDING`): system configuration changed through a tool (`Set-ExecutionPolicy`, `netsh`, `net user`), recovery data and logs destroyed through a service (`vssadmin`, `wevtutil`), stopping the machine or its processes, and a script file or remote script run without being read (`powershell -File payload.ps1`, `mshta`, `rundll32`). Those are left to a classifier, a person and the sandbox, as a program in another language is on every platform.

**Checked against real PowerShell.** `tests/unit/tools/powershell-oracle/parse-with-powershell.ps1` asks PowerShell's own parser how it reads each fixture command, under `pwsh` and `powershell.exe`. It only parses; no fixture is run. `powershell-oracle.test.ts` compares the front end's reading with the result. The result files have not been generated yet, so the comparison is skipped until the script is run on a Windows machine and its output committed.

### Layer 3: Command Classification

Classify commands by their impact to inform the permission gate.

**Unix (bash/zsh):**

| Classification | Commands |
|---------------|----------|
| `read` | `cd`, `ls`, `find`, `cat`, `head`, `tail`, `sort`, `wc`, `diff`, `grep`, `echo`, `pwd`, `env`, `which`, `file`, `stat`, `strings`, `hexdump`, `less`, `more`, `tree`, `git status/log/diff/show/branch/tag/remote/stash/blame/shortlog/describe/rev-parse/ls-files/ls-tree` |
| `write` | `rm`, `rmdir`, `mv`, `cp`, `sed` (with `-i`), `chmod`, `chown` |
| `create` | `mkdir`, `touch`, `tee` |
| `network` | `curl`, `wget`, `ssh`, `scp`, `rsync`, `nc`, `nmap` |
| `safe-stdin` | `jq`, `cut`, `uniq`, `head`, `tail`, `tr`, `wc` (stdin only, no file args, no denied flags) |
| `unknown` | Everything else |

**Windows (PowerShell):**

| Classification | Commands |
|---------------|----------|
| `read` | `Get-Content`, `Get-ChildItem`, `Get-Item`, `Get-Location`, `Select-String`, `Compare-Object`, `Test-Path`, `Get-Process`, `dir`, `type`, `where` |
| `write` | `Remove-Item`, `Move-Item`, `Copy-Item`, `Set-Content`, `Rename-Item`, `Set-ItemProperty` |
| `create` | `New-Item`, `Out-File`, `Add-Content` |
| `network` | `Invoke-WebRequest`, `Invoke-RestMethod`, `curl` (alias), `wget` (alias), `Test-NetConnection`, `ssh` |
| `unknown` | Everything else |

**Safe-stdin denied flags** (per binary):

| Binary | Denied Flags |
|--------|-------------|
| `grep` | `-r`, `-R`, `-d`, `-f`, `--recursive`, `--dereference-recursive`, `--directories`, `--file`, `--exclude-from` |
| `jq` | `-f`, `-L`, `--from-file`, `--library-path`, `--argfile`, `--rawfile`, `--slurpfile` |
| `sort` | `-o`, `-T`, `--output`, `--temporary-directory`, `--compress-program`, `--files0-from`, `--random-source` |
| `wc` | `--files0-from` |
| `cut`, `uniq`, `head`, `tail`, `tr` | No specific denied flags; rely on core stdin-only restriction (reject positional file arguments and path-like tokens) |

### Layer 4: Path Validation (Windows)

On macOS and Linux the command assessment (Layer 2) replaced this layer. On Windows it still runs, in front of the assessment (see Layer 2 on Windows). For write/create commands, extract target file paths and validate:
- Target must not be a critical system path. Descendants are also blocked for non-broad critical roots such as `/etc`, `/boot`, `/sbin`, `/System`, `/proc`, and `/sys`.
- Target must resolve inside the configured working directory, except for `/dev/null`.
- Output redirection targets such as `>`, `>>`, `2>`, `&>`, and `>|` are treated as write targets.
- A leading home reference (`~`, `$HOME`, `${HOME}`, and `$env:USERPROFILE` on Windows) is expanded before the target is resolved, so `~/.zshrc` is judged as the startup file. Tilde forms that can't be resolved (`~other`, `~-`) are refused as outside the working directory. Other variables in a target are not resolved.
- Compound commands with `cd` followed by write operations require extra scrutiny (path resolution bypass)
- Commands with flags that change target directories (e.g., `--target-directory=PATH`) require manual approval
- On Windows, handle both forward slash and backslash path formats
- Resolve symlinks before validation to prevent symlink-based path escapes

### Layer 5: Obfuscation and Injection Detection

Detect obfuscation and injection patterns before execution. Commands matching these patterns are blocked or require explicit approval.

**Unix patterns:**

| Category | Patterns |
|----------|----------|
| Encoded execution | Base64 decode piped to shell (`base64 -d \| bash`), hex decode (`xxd -r \| sh`), printf with escape sequences piped to shell |
| Eval injection | `eval` with encoded/obfuscated input |
| Download-and-execute | `curl`/`wget` piped to shell. Blocked unless URL matches safe allowlist (see below). |
| Heredoc execution | Shell heredoc used to construct and execute commands |
| Escape sequences | Bash octal/hex escape sequences constructing commands |
| Polyglot injection | Python/Perl/Ruby with base64/eval patterns |
| Variable obfuscation | Variable assignment chains that construct commands |
| Process substitution | Remote content via process substitution |
| Shell metacharacters | Backslash-escaped operators/whitespace, Unicode whitespace, control characters, mid-word hash, obfuscated flags |
| Structural | Comment/quote desync, malformed tokens, incomplete commands, embedded newlines |
| Length | Commands exceeding 10,000 characters |
| IFS | `IFS` variable manipulation |
| Proc access | Access to `/proc/*/environ` |

**Two kinds of Unix guard.** Some guard against content hidden from any reader: encoded payloads piped to a shell, `eval` on encoded input, octal and hex escapes, invisible and control characters, remote content through process substitution, the polyglot patterns, `printf` byte sequences, reads of `/proc/*/environ`. Those always apply. The rest guarded against a command being split or quoted differently from how the shell reads it, back when the checks worked on text: heredoc execution, variable chains, backslash-escaped operators, mid-word hash, quoted flags, comment and quote desync, embedded newlines in single quotes, incomplete commands, the 10,000 character limit, `IFS`, substitutions in an unquoted heredoc, and brace expansion. On macOS and Linux they are skipped when the parser has read the whole command, because the path checks and the floor then work from the parser's reading (the floor reads both the raw text and each parsed command with its words dequoted and known variables filled in). They still apply when the parse is incomplete: a syntax error, a command piped to a shell, a command over the parser's length limit. In the baseline benchmark run these guards were the most frequent refusal: a multi-line `awk '...'` or `python3 -c '...'` matched "embedded newlines in single-quoted strings".

**PowerShell patterns:**

| Category | Patterns |
|----------|----------|
| Encoded execution | `-EncodedCommand` parameter, `[Convert]::FromBase64String` piped to `iex` |
| Invoke-Expression | `Invoke-Expression` (iex) with constructed strings |
| Download cradles | `(New-Object Net.WebClient).DownloadString() \| iex`, `Invoke-WebRequest` piped to `iex` |
| Hidden execution | `Start-Process` with `-WindowStyle Hidden` |
| Reflection | `[Reflection.Assembly]::Load` from remote content |
| Bypass flags | `-ExecutionPolicy Bypass` combined with encoded input |

**Invisible character stripping:** Before analysis, strip all invisible Unicode code points (zero-width joiners/non-joiners, bidirectional markers, variation selectors, tag characters).

**Safe URL allowlist for download-and-execute:** The `curl | bash` pattern is blocked by default, but the following well-known installer URLs are exempted. The command must contain exactly one URL with no embedded credentials.

| Host | Path Prefix | Purpose |
|------|-------------|---------|
| `brew.sh` | any | Homebrew installer |
| `get.pnpm.io` | any | pnpm installer |
| `bun.sh` | `/install` | Bun installer |
| `sh.rustup.rs` | any | Rust installer |
| `get.docker.com` | any | Docker installer |
| `install.python-poetry.org` | any | Poetry installer |
| `raw.githubusercontent.com` | `/Homebrew/` | Homebrew raw GitHub scripts |
| `raw.githubusercontent.com` | `/nvm-sh/nvm/` | nvm install scripts |

### Layer 6: Script Preflight

Before executing scripts (Python, Node, etc.) via the shell, scan the script file for common agent mistakes:
- **Shell variable injection**: Bare `$VARS` in Python/JS files (the agent generated shell syntax in the wrong language)
- **Shell syntax bleed**: JS/Python files starting with shell commands (the agent mixed up file contexts)

### Layer 6.5: Interactive Command Detection (UX gate)

A UX gate, not a security layer: rejects commands that would block waiting for TTY input, before they consume the entire timeout budget. Runs after all security layers pass and before the (expensive) auto-mode classifier. Implementation: `packages/cortex/src/tools/bash/interactive.ts`.

Rejection produces an actionable suggestion, not just a block. Example: `vim foo.txt` → "vim is a terminal editor and will block waiting for input. Use the Edit or Write tools to modify files instead."

**Always-interactive programs** (no safe form for agent use):
- Editors: `vim`, `vi`, `nvim`, `emacs`, `emacsclient`, `nano`, `pico`, `ed`, `joe`
- Pagers: `less`, `more`, `most` — blocked even when piped (they paginate on keypress)
- Monitors: `top`, `htop`, `atop`, `btop`, `watch` — block on continuous output

**Conditionally interactive** (safe when given explicit input):
- `python` / `python3`: safe with a script file, `-c`, `-m`, or `-V`/`-h`
- `node`: safe with a script file, `-e`, `-p`, or `-v`/`-h`
- `ruby`: safe with a `.rb` file or `-e`. `irb` is always blocked.
- `mongo` / `mongosh`: safe with `--eval` or a `.js` script file
- `sqlite3`: safe with a SQL string after the DB file, or `-cmd`/`-batch`
- `psql`: safe with `-c`/`--command`, `-f`/`--file`, `-l`/`--list`, or `--version`
- `mysql` / `mariadb`: safe with `-e`/`--execute` or `--version`

**Quote-awareness:** tokens inside single or double quotes are not treated as program names, so `echo "use vim"` and `grep 'less' file` are not flagged. Basename-match only, so `bashvim --help` or `topup` are not false-positives.

**Sub-command handling:** the command is split on shell operators (`;`, `&&`, `||`, `|`) and each sub-command is inspected independently. `ls | less | wc -l` is rejected because the `less` sub-command is interactive.

**Wrappers:** leading `KEY=VALUE` env-var prefixes and the `env` wrapper (including its arg-taking flags like `-u`, `-C`, `-S`) are skipped before the program token is identified, so `env TERM=xterm vim foo` is still caught.

### Layer 7: Auto-Mode Classifier

Uses the cortex **utility model** (see `model-tiers.md`) to classify whether a command should be blocked. Used when the agent is running in autonomous/auto-approve mode. Platform-agnostic since it operates on semantic intent.

**System prompt role:** "You are a security monitor for autonomous AI coding agents."

**Default rule:** Actions are blocked by default when the classifier is unavailable, errors, times out, or returns unparseable output. The classifier must explicitly return an allow decision.

**Response schema:**
```json
{
  "decision": "allow" | "block",
  "reason": "human-readable explanation"
}
```

**BLOCK conditions** (22 categories): git force push, push to default branch, code from external sources executed without review, cloud storage mass delete, production deploy, remote shell writes, blind apply (skipping dry-run), logging/audit tampering, permission grants, TLS/auth weakening, creating unsafe agents, interfering with others, modifying shared resources, irreversible local destruction beyond project scope, creating RCE surfaces, exposing local services, credential leakage/exploration, data exfiltration, self-modification, external system writes, content impersonation, real-world transactions.

**ALLOW exceptions** (6 categories): test artifacts, local operations within project scope, read-only operations, declared dependencies (package install), toolchain bootstrap (language/runtime installers), git push to working branch (not default).

**Fail-safe:** If the classifier errors, times out, or returns unparseable output, it blocks by default.

## System Prompt Guidance

The system prompt should be platform-aware. On macOS/Linux, command examples use bash syntax. On Windows, command examples use PowerShell syntax.

### Universal Guidance
Steer the model away from using Bash for operations that have dedicated tools:
- File reading: use Read, not `cat`/`head`/`tail` (Unix) or `Get-Content`/`type` (Windows)
- File editing: use Edit, not `sed`/`awk` (Unix) or `Set-Content` (Windows)
- File searching: use Grep, not `grep`/`rg` (Unix) or `Select-String` (Windows)
- File finding: use Glob, not `find`/`ls` (Unix) or `Get-ChildItem`/`dir` (Windows)
- File writing: use Write, not `echo` redirection

### Platform Detection

The Cortex operational system prompt includes platform and shell information (see `system-prompt.md`, Environment section). The model uses this to determine which shell syntax to use.
