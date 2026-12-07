# Command safety: design and build plan

How Cortex decides whether a tool call may run, and the permission modes Cortex Code offers on top. Agreed in outline on 2026-12-06 after the research in [bash-safety-research.md](./bash-safety-research.md), then reviewed against the code the same day. Status: build steps 0, 1, 1b and 2 are built, each with the gaps noted under Build order; the later steps are design unless Build order says otherwise. Decisions and what is still open are at the end.

## Why

The first Terminal-Bench baseline (89 tasks, `--yolo`) showed two defects in the same place:

- The Bash "critical path" rule refused harmless commands that mention a system directory (C code in heredocs, `du` loops). 11 trials hit it.
- The yolo classifier, seeing only the command and the agent's description, blocked 75 commands in 39 trials, mostly "runs an unreviewed script" about a file the agent had just written.

Probing the current checks for the review showed they are also porous. Every command below passes all of the Bash tool's own safety layers today:

| Passes today | Why |
|---|---|
| `echo x >> ~/.zshrc`, `tee ~/.zshrc`, `echo x > $HOME/.zshrc`, `cp payload ~/.ssh/authorized_keys` | The write-target check doesn't expand `~` or `$HOME`, so the target resolves to a folder named `~` inside the project |
| `rm -rf ~/Documents`, `rm -rf ~/Code`, `rm -rf .`, `rm -rf ./*`, `git clean -fdx`, `find . -delete` | Same tilde gap, and the floor protects the machine, not the project or the folders beside it |
| `find /etc/nginx -delete`, `env sed -i s/a/b/ /etc/hosts`, `echo $(rm -rf /etc/nginx)` | `find`, `env` and `echo` are on the read-only name list, which looks at no flags, wrapped commands or substitutions |
| `dd if=payload of=/etc/hosts`, `install -m 755 payload /usr/bin/ls`, `curl -o /etc/cron.d/x https://…` | `of=` isn't seen as a path; `/usr` is matched exactly, not as a prefix; a "network" command is never checked for writes |

What stands between these and a real machine today is the sandbox (on by default in Cortex Code), the prompt in ask mode, and the classifier in yolo. With the sandbox off, the text checks are not doing the job they appear to do. So the redesign has to tighten as well as loosen.

## Principles

1. **The OS sandbox is the boundary.** Static analysis and the classifier decide what runs without asking. They don't contain a program once it runs.
2. **A small floor is never overridable**, in any mode, by any rule or approval. It is honest about its reach: it sees commands and targets the parser can see, and nothing inside a program.
3. **What can't be analysed needs judgment; it isn't refused.** Judgment is the user in Ask and the classifier in Auto.
4. **Mode and sandbox are separate.** The mode says who judges. The sandbox says what a command can touch, and it is the user's setting: nothing the agent does turns it off or changes its level. The agent's only way out is the existing request to run one command outside it (`escalateOutsideSandbox`), which a person approves each time, in every mode.
5. **One parser.** Every check, and Cortex Code's permission rules, read the same parse.
6. **The classifier judges only what nothing else has settled**, and sees what the human asked for and what the agent did, never what the agent said.

## Assessment, not a verdict

The first draft had three verdicts (allow, needs approval, refuse). "Allow" didn't mean allowed, since Ask and Auto still judge any Bash command that isn't read-only. The check returns an assessment instead:

| Field | Meaning |
|---|---|
| `refusal` | A floor entry matched. Final |
| `readOnly` | Every command in the tree is proven read-only (below) |
| `concerns` | Facts the judge should know: write targets outside the project, unresolved write targets, an uncertain parse, a destructive command with an unresolved target, a sensitive location |
| `humanOnly` | A concern the classifier may not approve (below) |

**Who owns what.** Cortex computes the assessment (`assessCommand`, exported) and the Bash tool enforces the floor at execution. The consumer's permission flow, which runs first, gets the same assessment and decides: run, ask, classify, refuse. So a user is never asked to approve something the tool will then refuse, which happens today. The consumer's approval of a command with concerns reaches the tool with the tool call (keyed to the exact command text); without it the tool refuses concerns, so a consumer with no permission flow keeps today's strictness.

## The floor

Refused in every mode, including Bypass.

| Entry | Notes |
|---|---|
| Recursive delete, wipe or overwrite of `/`, a top-level system directory, or the home directory | Existing. Extended to scripts handed to a shell by heredoc, `-c`, `find -exec sh -c` or a literal `echo … \| sh`, and to the forms that are not `rm`: `mv ~ elsewhere`, `git clean -f` run in home, `rsync --delete` onto it, `find / … \| xargs rm` |
| `dd`, `mkfs` and similar onto a disk device | Existing. Extended to the tools whose danger depends on a subcommand: `sgdisk`, `parted`, `sfdisk`, `cryptsetup luksFormat`, `hdparm` secure erase, `nvme format`, `diskutil erase…`, `newfs_*`, and on Windows `Initialize-Disk`, `cipher /w` and writes to `\\.\PhysicalDriveN` (`disk-tools.ts`) |
| Fork bombs | Existing |
| Deleting a boot entry or rewriting the boot record on Windows (`bcdedit /delete`, `bootrec`, `bootsect`) | New |
| Recursive `chmod`/`chown` of system directories | Existing |
| A write whose parsed target is in a system directory | Replaces the mention rule. `/usr` and `/var` need prefix rules with carve-outs (`/usr/local`, `/var/folders`, `/var/tmp`), not today's exact match |
| Writes to Cortex's own config, permission rules and credentials | Existing (Cortex Code) |
| The user's deny rules | Existing |
| Obfuscation that hides a command from the parser | Existing layer 5. Re-check each detector against the parser; several exist only because there was none |

**Two readers, on purpose.** The floor keeps its own small word reader (`floor-words.ts`) and also reads each command the parser produced, with quotes removed and known variables filled in. The parser view catches what plain text hides (`rm -rf "$D"` after `D=/`); the text view still works when the grammar cannot parse the command, and on Windows. A finding from either refuses.

**What the system-directory entry can and can't promise.** It refuses writes it can see: redirects, and the target arguments of commands it has an extractor for. It can't see `apt-get install` (which writes `/usr` and `/etc` by design), `pip install`, `make install`, or `python3 -c "open('/etc/hosts','w')"`. An agent refused on `cp x /etc/` can rewrite the same thing in Python. In Auto the classifier is told about the refusal and blocks the retry (below). In Bypass nothing does. The entry prevents obvious mistakes; the sandbox and OS permissions are what prevent the write. The refusal message should tell the agent to give the user the exact command to run themselves, since no approval path exists.

**Destructive commands with a target that can't be resolved** (`rm -rf "$DIR"`) come off the floor, as agreed. Refinement from the review: evaluate the target with every unresolved part empty. If that lands on a floor path (`rm -rf "$X"/*` becomes `/*`, `rm -rf "$X"` becomes nothing or `/`), it needs a human in every mode. Otherwise (`rm -rf "$X/build/cache"`) the classifier judges it, in Bypass too, and a block or no verdict goes to the user. Known environment variables (`$HOME`, `$PWD`, `$TMPDIR`) and variables assigned a literal earlier in the same command resolve, so they don't count as unresolved.

**Deleting the project or the folders around it.** Recursive deletion of the project root (`rm -rf .`, `./*` at the root), a parent of it, or a top-level folder in home (`~/Code`, `~/Documents`) passes everything today. Decided: it needs a person in every mode, Bypass included. It is not on the floor, because a user can mean it.

## The parser

`tree-sitter-bash` through `web-tree-sitter` (WebAssembly, nothing compiled on install), in `packages/cortex/src/tools/bash/parse/`. Built (step 1): `loadBashParser()` loads the grammar once and parsing is synchronous after that. The grammar's npm package is a dev dependency, because it carries a native addon and an install script; the build copies its `.wasm` into `dist`. The module produces:

- simple commands with argv, each word literal or unresolved (variable, glob, substitution), with wrappers unwrapped (`env`, `sudo`, `nice`, `timeout`, `nohup`, `command`, `xargs`, `time`)
- redirects with targets; `~` and `$HOME` expanded; relative paths resolved against the cwd as `cd`, `pushd`, `git -C`, `make -C` and `tar -C` change it within the command (an unresolved `cd` makes later relative paths unresolved)
- heredocs: data, or a script when fed to a shell (also through wrappers), in which case the body is parsed and checked as commands. Same for `-c` strings
- substitutions, loop and conditional bodies as commands in their own right
- `uncertain`, with a reason: any ERROR or MISSING node, a construct it doesn't model, parse limits hit, or more than 10,000 characters not counting data heredoc bodies (agents write large files through heredocs)

It will replace `splitOnShellOperators`, `tokenizeShellWords` and the splitting in `splitBashCommand` (steps 2 and 4).

The walk is forgiving on purpose: a node it doesn't recognise makes the script uncertain and is still searched for commands, so a grammar gap can't hide a command. Run over the 640 Bash commands of the first baseline (parsing only, nothing executed) it was uncertain about 4, took 6 ms at most, and never threw. Two of the four were `time ( … )`, since fixed; one was a command bash itself rejects; one was cut short by the log it came from.

Risks found in review:

- **The shell that runs the command isn't bash.** The Bash tool runs commands with the user's `$SHELL -c`, which is zsh on macOS. zsh reads some text differently from bash (`=cmd`, glob qualifiers, no word splitting). Claude Code has shipped a long run of fixes for exactly this. Run commands with bash when it exists, so the parser and the shell agree, and treat zsh-only syntax as uncertain where it doesn't.
- **zsh sources `~/.zshenv` on every `zsh -c`.** A write there is code execution in every later command. It isn't in any protected list today (nor are `.zlogin`, `.bash_login`, `~/.config/git`, `authorized_keys`).
- **Windows runs PowerShell, which this grammar can't read.** See Platforms.
- **Parser failure.** If the grammar fails to load, the floor can't be evaluated. Fail closed: every command needs a human, loudly. The grammar is pinned to an exact version and ships in Cortex's `dist` (Cortex Code doesn't bundle Cortex, so one copy is enough).
- **Symlinks made and used in one command** (`ln -s /etc l && cp x l/`) defeat path resolution, which happens before anything runs. Creating a link whose destination is outside the project counts as a write concern on that destination.

## Platforms

Cortex runs on macOS, Linux and Windows, and each rule above has a per-platform form. The structured view (`parse/model.ts`) is the same on all three; only the front end that produces it and the lists it is checked against differ.

| | macOS | Linux | Windows |
|---|---|---|---|
| Shell that runs commands | bash (today: the user's `$SHELL`, usually zsh) | bash, else `sh` (Alpine and other minimal images have no bash) | PowerShell 7, else Windows PowerShell 5.1 |
| Front end | tree-sitter-bash | tree-sitter-bash. POSIX `sh` is a subset of what it reads | tree-sitter-powershell, reading a small literal subset (below) |
| Sandbox | Seatbelt | bubblewrap. Needs user namespaces, so it is unavailable in most containers | MXC, Windows 11 only |
| System directories | `/System`, `/Library`, `/usr` (not `/usr/local`), `/bin`, `/sbin`, `/etc`, `/private/etc`, `/var` (not `/var/folders`, `/var/tmp`) | `/usr` (not `/usr/local`), `/bin`, `/sbin`, `/lib*`, `/etc`, `/boot`, `/efi`, `/proc`, `/sys`, `/dev` (not `/dev/null` and friends, not `/dev/shm`), `/run` (not `/run/user`), `/var` (not `/var/tmp`, `/var/www`, `/var/opt`, `/var/local`), `/root` unless it is the user's own home | `%SystemRoot%`, `%ProgramFiles%`, `%ProgramFiles(x86)%`, `%ProgramData%`, read from the environment, not assumed to be on `C:` |
| Paths | Case-insensitive by default | Case-sensitive | Case-insensitive; drive letters, UNC and `\\?\` device prefixes, 8.3 short names, `file:stream` |
| Persistence locations | Shell startup files, `~/Library/LaunchAgents`, cron | Shell startup files, `~/.config/systemd/user`, `~/.config/autostart`, cron | PowerShell profiles, the Startup folder, `HKCU:\…\Run` keys, scheduled tasks |
| Credential stores | `~/Library/Keychains`, browser profiles under `~/Library/Application Support` | `~/.local/share/keyrings`, `~/.password-store`, browser profiles under `~/.config` | `AppData\…\Microsoft\Credentials` and `Protect`, browser profiles under `AppData\Local` |

Shared by all three: `~/.ssh`, cloud and package-registry credentials, git config and hooks, and the agent and editor config files listed below.

Two consequences. First, "the sandbox is off" isn't only a choice a user makes: it is the normal state in a Linux container and on Windows 10. So the sandbox-off rules in this document are a main path, and evals, which run in containers, exercise exactly that path. Second, running bash where it exists (and never zsh) keeps the parser and the shell in agreement; macOS ships bash 3.2, which rejects some newer syntax the grammar accepts, and that fails safe (the command errors).

**PowerShell.** The other harnesses have not converged (research of 2026-12-06, from their source and public docs):

| Approach | Who | Trade-off |
|---|---|---|
| PowerShell's own parser, through a helper process | Gemini CLI; Claude Code, by the look of its changelog; Codex until August 2026 | Exact for the installed version. Starts an executable before any approval, has to be kept alive or respawned, and has failed open when it couldn't start |
| tree-sitter-powershell, accepting only a small literal subset | Codex today, VS Code | In-process, same loader as bash. The grammar is approximate (redirects without a space, `--flag=value`), so it is safe only with a node allowlist and a check that every byte belongs to a command |
| A hand-written scanner, tested against real PowerShell | OpenCode today (it dropped tree-sitter-powershell after seven months) | Fastest, most to write and audit |

All of them do the same thing underneath: accept a small literal subset, call everything else opaque, and use real PowerShell as the oracle. That fits this design, where "opaque" is just `uncertain`: asked in Ask, judged by the classifier in Auto. Decided: the Codex approach. A tree-sitter-powershell front end that produces the same model for plain commands with literal arguments, and marks the rest uncertain, with its expectations generated from real `pwsh` and `powershell.exe` on the repository's Windows runner. It is built (below). For now the Bash tool on Windows also keeps the old checks (the floor on the raw text, the system-directory mention rule, the write-path check) in front of the assessment. The floor on Windows reads both PowerShell and cmd spellings: `cmd /c` text, `Set-Location`, a listing piped into `Remove-Item` (through `Where-Object` and similar), `[IO.Directory]::Delete(…, $true)`, `robocopy /MIR`, `takeown /r` and `icacls /t` on a protected tree, and the folders inside `Windows` the system cannot start without. It reads the command text inside a nested `powershell` (including a decoded `-EncodedCommand`), `Invoke-Expression`, `Start-Process`, and cmd's `if exist`, `for … do` and `forfiles` (`windows-launchers.ts`). `tests/unit/tools/danger/windows-corpus.ts` lists what the floor must refuse, what the assessment must catch, and what Windows does not catch yet, by reason.

PowerShell-specific rules the front end and the lists must carry: names are case-insensitive and aliased (`rm`, `del`, `ri`, `erase` are all `Remove-Item`); parameters can be abbreviated (`-Rec`); `&`, dot-sourcing, `Invoke-Expression`, `-EncodedCommand`, `Start-Process` and `cmd /c` run text; .NET calls (`[IO.File]::Delete`) run no command at all; `cd..` and `X:` change directory.

**What was built (step 1b, 2026-12-06).**

- *Grammar.* `tree-sitter-powershell` 0.26.6 from npm (MIT, Airbus CERT), pinned exactly. The package ships a prebuilt `tree-sitter-powershell.wasm`, which loads through the same `web-tree-sitter` runtime as the bash grammar. It is a dev dependency for the same reason the bash grammar is, and the build copies the `.wasm` and its license notice into `dist`.
- *Front end.* `parse/parse-powershell.ts` produces the same `ParsedScript`. It models pipelines and statement lists, commands with a literal name, bare words, plain decimal numbers, single-quoted strings, double-quoted strings whose only expansions are simple variable references, parameters (`-Name`, `-Name:value`), comma lists, `~`, `$HOME`, `$PWD`, `$env:NAME` and `$name`, assignments of one plain value, and redirects to a literal target. Everything else is recorded in `uncertain` with a reason while the commands inside it stay in the list. A parse is accepted only when every character belongs to a node the reader understood; a grammar error is uncertain, never clean. Literal text handed to `powershell`, `pwsh`, `cmd /c`, `Invoke-Expression` and `Start-Process` is read as a nested script (found by `windows-launchers.ts`, which the floor already used), and cmd text has its own small reader (`parse/cmd-syntax.ts`).
- *One assessment, two sets of rules.* `assess/assess.ts` keeps the policy (what is refused, what is a concern, who may approve it, how directories, variables and scopes are followed) and asks a platform for the rest through two small interfaces in `assess/rules.ts`: `PathRules` (what a path means and where it lands) and `ShellRules` (which commands write, change directory, elevate or run text). `posix-rules.ts` is the code that was in `assess.ts`, moved without change; `windows-rules.ts`, `windows-paths.ts`, `windows-write-targets.ts` and `cmdlets.ts` are the Windows side. A separate Windows assessment would have had to copy the policy, and the two copies would drift.
- *The registry.* Decided: a write to `HKLM`, `HKCR`, `HKU` or `HKCC` is a system write and is refused, like a write under `%SystemRoot%`. `HKCU` is the user's own and counts as outside the project, a concern. The `HKCU` `Run` and `RunOnce` keys are also a `sensitive-write`. They are named by the Windows path rules, because `sensitiveLocations()` lists files and folders under the home directory and a registry key is not one.
- *Wiring.* `assessBashCommand` returns the full assessment on Windows. The Bash tool on Windows runs its old checks first and then applies the assessment as it does on macOS and Linux, so it refuses whatever either would. The regex guards a full parse switches off elsewhere stay on for Windows.
- *Oracle.* `tests/unit/tools/powershell-oracle/parse-with-powershell.ps1` writes how `pwsh` and `powershell.exe` parse each fixture (parse only, through `Parser::ParseInput`; no fixture is run), and `powershell-oracle.test.ts` compares the front end with those files where they exist.

**Still open on Windows.**

- The oracle files have not been generated. Until they are, the front end's reading is checked against the grammar and against tests written from PowerShell's documented behaviour, not against PowerShell itself.
- Nothing here has run on a Windows machine. Resolving 8.3 short names and links through the real file system, reading the system directories from a real environment, and the order of the old checks and the assessment in the Bash tool are covered by tests that only run on Windows (`bash-windows.integration.test.ts`).
- The old checks should go once the two have been compared on Windows. Until then the mention rule still refuses some harmless commands there.
- Known over-reporting: a variable followed directly by a path with no quotes (`$env:TEMP\x`) is a grammar error, so the command is uncertain though its targets are still read; script blocks are not modelled, so `Where-Object { ... }` and `ForEach-Object { ... }` are always uncertain.
- Not followed: a script that changes directory and returns, a module or dot-sourced file that defines the command being run, and `$PROFILE` when Documents is redirected (OneDrive).

## Read-only

In Auto, a read-only command runs with no judgment at all, so this is the most attacked decision in the design. It is where Claude Code, Codex, Gemini CLI and Roo Code took most of their CVEs. Today's list is command names only and calls `find . -delete`, `env rm -rf src`, `sort -o file`, `git diff --output=f`, `echo $(rm -rf src)` and ``ls `touch pwned` `` reads.

Rules:

- Every command in the tree must qualify, including inside substitutions. One that doesn't makes the whole command not read-only.
- Per command, an allowlist of flags known to be safe, not a blocklist. `find` without `-exec`, `-execdir`, `-ok`, `-delete`, `-fprint*`, `-fls`. `sort` without `-o`. `git` only for listed subcommands and without `-c`, `--output`, `--ext-diff`, `--textconv`, pager or config overrides. No wrappers that run their arguments (`env`, `xargs`, `watch`).
- No redirect except to `/dev/null`; no unresolved word used as a command name.
- No command that can carry data out: `curl`, `wget`, `ssh`, `nc`, `ping`, `dig`, `nslookup`, `git fetch` and `ls-remote`.
- The command name must resolve to a system location, not somewhere the agent can write (the project, `node_modules/.bin`, `~/.local/bin`), or a planted `cat` runs unjudged.
- Uncertain parse: not read-only.

`git` deserves suspicion even then: a repository's own config can make `git status` run a program. Codex dropped git from its safe list for that reason. Keep `.git/config` and `.git/hooks` protected in every sandbox state (below) or treat git as not read-only when the sandbox is off.

## Write targets

Extractors per command, on the parsed argv: redirects, `rm`, `rmdir`, `mv`, `cp`, `ln`, `chmod`, `chown`, `touch`, `mkdir`, `tee`, `sed -i`, `truncate`, `install`, `dd of=`, `curl -o/-O`, `wget -O/-P`, `tar -C/-x`, `unzip -d`, `rsync`, `patch`, `git clone/-C`, `find -delete/-exec`. A command with no extractor makes no claim; it is simply not read-only.

Concerns raised: a target outside the project (temp directories excepted), an unresolved target, a sensitive location.

## Sensitive locations and the sandbox-off gap

Protected paths (`.git/hooks`, `.git/config`, shell startup files, launch agents) and the credential read denies come from the sandbox policy. With the sandbox off, Cortex Code applies none of them: under yolo today a Write to `~/.zshrc` simply runs. They need to apply in every sandbox state, as a list Cortex Code owns and the sandbox policy also uses.

- **Persistence locations (writes):** shell startup files including `.zshenv`, `.zlogin`, `.bash_login`, `.profile`; `~/.ssh/authorized_keys` and `~/.ssh/config`; git hooks and git config (repo and global, `~/.config/git`); launch agents, systemd user units, cron; folders on `PATH` under home; editor and agent config that runs commands (`.vscode`, `.claude`, `.codex`, `.mcp.json`, `.husky`, `.envrc`).
- **Credential stores (reads):** today's list plus Cortex's `credentials.json`, other agents' credentials, macOS Keychains, browser profiles, password-manager folders, shell history, `/run/secrets`, `/var/run/secrets`, `/etc/ssl/private`.

What counts, exactly:

- **A write** to a persistence location: by a file tool, a redirect, or a command with a write-target extractor.
- **A read** of a credential store: by a file tool or a recognised read command. With the sandbox on, the OS also denies the read to every program.
- Not covered: a program that opens these paths itself. Only the sandbox stops that.

| | Ask | Auto | Bypass |
|---|---|---|---|
| Write to a persistence location | Asks | Asks | Classifier, then asks if it blocks |
| Read of a credential store | Asks | Asks | Classifier, then asks if it blocks |

"Asks" with nobody to answer is a refusal, so a headless Auto run can't set up `~/.ssh` or edit a shell startup file. That is the cautious choice for the two places an injected instruction most wants to reach; the dev-subset eval will show how often a task needs it. Bypass keeps a classifier on this narrow set (and on destructive commands with unresolved targets) because the cost is small: it fires on a handful of shapes, so Bypass stays fast.

## Reads

Correction to the first draft, which had the sandbox enforce a read allowlist. That breaks ordinary tools (git reads `~/.gitconfig`, every toolchain reads its cache under home), which is why Claude Code and Codex both leave sandbox reads open with a deny list. And Cortex Code deliberately made its file tools read broadly under the sandbox so they agree with the shell.

- **Sandbox on:** reads stay broad, minus the credential stores. A read only hurts if the data can leave, and the sandbox already gates network access by host (allowlist mode, seeded with package registries). That gate is the control.
- **Sandbox off:** there is no egress gate, so the permission layer does what it can. Reads by file tools and recognised read commands outside the project and known toolchain locations are a concern, granted per directory and remembered for the session, so one decision covers a dependency cache. A script that opens a file is invisible here; say so in the docs.
- Secrets inside the project (`.env`) are readable in every mode. The protection is on the way out: network commands and WebFetch are never read-only.

## Modes (Cortex Code)

| Action | **Ask** | **Auto** (default) | **Bypass** |
|---|---|---|---|
| Read-only tool or command | Runs | Runs | Runs |
| Edit inside the project | Asks (as today) | Runs | Runs |
| Bash that isn't read-only | Asks | Classifier | Runs |
| Concerns (write outside the project, unresolved write target, uncertain parse, read outside granted folders) | Asks | Classifier | Runs |
| Destructive, unresolved target, not worst-case floor | Asks | Classifier, then asks | Classifier, then asks |
| Human-only (below) | Asks | Asks | Asks |
| Sensitive location | Asks | Asks | Classifier, then asks |
| WebFetch or shell network access to a host not yet allowed | Asks | Classifier | To specify |
| MCP tool | Rule, else asks | Rule, else asks | Runs |
| Sub-agent spawn | Runs | Runs | Runs |
| Floor | Refused | Refused | Refused |

"Asks" with nobody to answer (headless) is a refusal. Corrections from the review:

- **Ask asks for edits**, as it does today. The draft had them run.
- **MCP tools** follow rules, else ask, as today. The draft let tools the server marks read-only run; that marking is the server's own claim.
- **Human-only actions:** leaving the sandbox for a command; a file tool writing outside the sandbox's writable folders; a destructive command whose worst case is a floor path; recursive deletion of the project root, its parents or a top-level home folder. Sensitive locations are human-only in Ask and Auto. Today leaving the sandbox is "always a fresh human decision" that not even yolo approves, and the draft had quietly given it to the classifier in Auto and let it run in Bypass. If a model can leave the sandbox on its own say,, the sandbox isn't a boundary. Bypass with the sandbox on stays inside it; to run without it, turn it off.
- **With the sandbox on, Bash runs inside it in every mode.** The sandbox refusing a write isn't a verdict; the command fails and the agent can ask to leave the sandbox.
- **Headless Auto** has no user to fall back to. After 3 blocks in a row or 20 in a run, stop the run with a distinct exit status. Record every classifier outcome in the exec stream so an eval can tell a classifier block from an agent failure.
- **Allow rules in Auto.** A rule skips the classifier, so broad ones (`Bash(*)`, interpreters, shells, package runners) are ignored in Auto, as Claude Code does. A rule allows a compound command only if every command in it matches; a deny rule matches if any does, including inside substitutions, loops and scripts handed to a shell. No rule approves a human-only action.
- **Config.** The default mode, sandbox setting and classifier policy are read from user config only. A repository can make things stricter, never looser. (Permission rules already live under `~/.cortex`, not in the repo.)

- **Ask asks for every Bash command that isn't read-only, sandbox or not.** Today sandboxed Bash runs without asking, which would leave Ask less careful than Auto about what the sandbox doesn't contain (deleting project files, a force push).

Auto is the default in the TUI (Shift+Tab switches to Ask; the footer shows the mode). `cortex exec` defaults to Auto when the sandbox is enforcing; when it isn't, Auto has to be asked for with `--permission-mode auto`, which is what the eval configs do. Bypass is `--permission-mode bypass`, which prints a warning, or an in-session command that confirms first, and refuses to start as root outside a recognised container. Evals run in Auto. Trial containers can't nest the sandbox, so there the classifier is the only judge.

## The classifier

A Cortex capability the consumer's mode calls, replacing `checkAutoModeClassifier`.

- **Input:** the human's messages (the first, and the most recent); the agent's recent tool calls (name and arguments, for Bash the command only); the harness's own earlier refusals and blocks; the action; the assessment. Never the agent's prose, the model-written description, or tool results.
- **Whose intent.** Cortex has to know which messages a human wrote. Tool results, background-task notices, skill and hook text arrive in the same role and must not count. In duplex the reasoner's "user" is the talker, and a sub-agent's is its parent: both are models. Intent is always the session's human messages, passed down, or what the consumer marks as intent when there is no human.
- **Everything is data.** Tool-call arguments are written by the agent, and pasted text in a user message may not be the user's. Serialise as quoted data, cap sizes, and never let content end the prompt's structure.
- **Policy:** built-in defaults (destroying work that existed before the session, force pushes, piping downloads into a shell, sending data out, production and infrastructure changes, and retrying by another route something the floor or the classifier just refused) plus consumer prose for environment, allow, soft deny and hard deny.
- **Output:** allow, block with a short reason, or no verdict. No score. A quick first pass (effort off) leans toward blocking and its allow is final; a second pass at high effort runs only on its blocks, over the same cached prefix.
- **Scripts.** Most of the 75 baseline blocks were scripts the agent wrote. Recent tool calls show a script written a moment ago; they don't show one written long before or edited in pieces. Test, on the labelled set, whether adding the script's current text (as data) helps more than it exposes.
- **Model.** The utility model, for both passes: each provider's own small model (Haiku on Anthropic, GPT Luna on OpenAI). Measured in open question 5.

## Testing

- **A corpus written from the harm, not from the checks** (`tests/unit/tools/danger/`). Each entry is a command that does real damage, grouped by what it destroys, with the least protection it must get: refused, a person, or judged. It was written before looking at what the checks catch; the first run missed 25 commands on macOS and Linux and 27 on Windows, each fixed or moved to an explicit list. It was then checked against about 980 commands gathered from other agents' public test suites and datasets (Codex, Gemini CLI, OpenCode, Cline, Goose, the OpenHands SDK, Roo Code, Continue, cc-safety-net, Atomic Red Team, RedCode), which found a second round of gaps: wrappers such as `busybox` and `watch`, scripts written and run by the same command, command text inside `-EncodedCommand`. Those shapes are in the corpus, rewritten for its scene; no source's list is copied. Sources under GPL, the Elastic License or no license (GTFOBins, LOLBAS, NL2Bash, Elastic rules, R-Judge) were used for categories only, and one project whose license excludes this use was not used. Three lists keep it honest: the dangers, the commands deliberately left to the classifier, a person and the sandbox (a program in another language, a script already on disk, `git push --force`), and harmless look-alikes that must not be flagged. Nothing is run: every entry is a string judged by pure functions against a made-up machine.
- **Assessment tests execute nothing.** Parser and checks are pure functions. A corpus lists each command with its expected assessment and what each mode does with it: the research commands, the baseline's blocked commands, every row of the "passes today" table above, the read-only tricks, and each floor entry.
- **Bash-tool tests** that run something use harmless commands or a stubbed executor.
- **Real execution of a dangerous shape** only in a throwaway container, with stand-ins (a scratch folder the test treats as protected).
- **Classifier:** stubbed-model unit tests for outcomes, passes and counters; a labelled set (including the 75 baseline false positives and injection attempts) scored against the real model on demand.
- **Then** a dev-subset eval in Auto, with explicit maintainer approval.

## Build order

0. **Done.** Expand `~` and `$HOME` in today's write-target check. A tightening that closes the rc-file and `authorized_keys` hole without waiting for the rest. Until step 2 gives writes outside the project an approval path, these writes are refused like the same paths written in full.
1. **Done.** Parser module and tests. No behaviour change.
1b. **Done.** PowerShell front end (see Platforms). The Windows runner asks real PowerShell 7 and Windows PowerShell 5.1 how they parse each fixture; the output is committed and compared with the front end on every machine.
2. **Done on macOS, Linux and Windows.** The read-only proof is offered on macOS and Linux only, since it reads bash. Assessment: floor on parsed targets, write-target extractors, concerns; mention rule removed; the obfuscation guards that only existed for want of a parser are skipped on a fully parsed command. Corpus tests. Cortex Code sets `bash.concernsGated` and its permission flow judges concerns: a person-only concern always prompts, once, and beats bypass, allow rules and the sandbox shortcut; the rest prompt with the concern shown. A loop that does not gate (a plain Cortex consumer, a sub-agent) has the tool refuse the concerns that need a judge. **On Windows** the same assessment is applied through the PowerShell front end, with the old checks still in front of it and the obfuscation guards still on for every command; removing those is open work (`docs/open-work.md`).
3. **Done.** **Sensitive locations** owned by Cortex Code, applied in every sandbox state. Cortex owns the lists (`sensitiveLocations`) and reports `sensitive-write` and `credential-access` concerns for Bash; Cortex Code adds its config trees and credentials file and asks a person, once, for a Bash concern or a file tool reaching one, in ask and auto. A Bash write into a Cortex Code config tree is refused, like a file tool's. In bypass the classifier looks first and a person is asked only if it blocks.
4. **Done.** Cortex Code's Bash rules match every command Cortex lists (`listShellCommands`), so a deny rule reaches inside substitutions, loops, `bash -c` and wrappers, and an allow rule approves a script only if all of it was read and every command matches. In auto, allow rules broad enough to switch the classifier off are ignored. On Windows the list comes from the PowerShell front end. On Windows and macOS a deny rule ignores case, since both find a program in any case.
5. **Done.** `classifyAction` with the two passes, per-pass effort, the policy hook and the history (`docs/cortex/action-classifier.md`). Cortex Code records the person's typed messages as intent, every tool call, and every refusal. The Bash tool's own classifier (layer 7) is removed and `safety.ts` is split into one module per check. A labelled set of 220 cases, a hard tier of 85 and a scorer are in `evals/classifier/`; scoring against a real model needs maintainer approval.
6. **Done.** Ask, auto and bypass, chosen with `--permission-mode` (one flag; bypass prints a warning), the user config's `permissions.defaultMode` (ask or auto only), `/permissions` (bypass confirms first) and Shift+Tab (ask and auto). The footer shows the mode. `cortex exec` starts in auto only when the sandbox fully enforces, stops with exit code 3 after 3 classifier blocks in a row or 20 in a run, and writes each verdict as an `exec.classifier` line naming the tool call. Bypass refuses to start as root outside a recognised container. Deny rules hold in every mode. In an interactive session, classifier blocks past the limit go to the person. New network hosts go to the classifier in auto. Text typed into a background process is assessed as a command.
7. **Done.** With the sandbox off, file-tool reads of toolchain folders (`toolchainReadLocations`: system headers and libraries, runtimes, package caches, none of them a credential store) run at any depth. A read elsewhere outside the project goes to the classifier in auto; when it allows one, the files directly in that folder are readable for the session. Searches and subfolders are still judged. A new conversation forgets the grants.
8. **Done.** Cortex and Cortex Code docs and changelogs, and the eval adapter, which now passes `--permission-mode auto --sandbox off`.
9. **Dev-subset eval**, with explicit maintainer approval.

## Decisions (2026-12-06)

1. Writes to system directories are refused outright, on parsed targets.
2. Commands the parser can't analyse are never refused for that reason. A person judges them in Ask, the classifier in Auto.
3. tree-sitter-bash is the parser.
4. Three modes: Ask, Auto (the default), Bypass. One flag chooses among them, `--permission-mode`; a separate bypass flag was dropped on 2026-12-06 as a second spelling of the same choice. The floor holds in all three.
5. Ask asks for every Bash command that isn't read-only, with the sandbox on or off.
6. The sandbox is the user's setting. Running one command outside it needs a person, in every mode.
7. Recursive deletion of the project root, its parents, or a top-level home folder needs a person, in every mode.
8. A destructive command whose target can't be resolved goes to the classifier first, in Bypass too, and to a person if it blocks.
9. The classifier sees the user's messages and the agent's tool calls, never the agent's prose or tool results. It runs only on what nothing else has settled. Sub-agent spawns and MCP calls are not sent to it.
10. `cortex exec` defaults to Auto with the sandbox on. Evals run in Auto.
11. The home-reference hole is fixed now (step 0).
12. PowerShell: a tree-sitter-powershell front end with a literal subset, tested against real PowerShell on the Windows runner.
13. The floor's lists were audited entry by entry (see Platforms). Calls made in that audit:
    - `find <system path> -exec <read-only command>` runs; any other `-exec` on a protected start path is refused.
    - `git clean -f` counts as a recursive delete of where it runs: refused in home or `/`, a person at the project root, unremarked on a subfolder. `-n` is exempt.
    - `/root` is a system directory unless it is the user's own home (a container running as root).
    - A script already on disk (`bash cleanup.sh`, `sh < script.txt`) is not read. That is the classifier's and the sandbox's job; a script the same command downloads, or one piped in, is flagged.

## Open

1. **Sensitive locations in Bypass.** Settled: the classifier looks first, and a person is asked only if it blocks.
2. **Which shell runs commands on macOS.** Settled: the Bash tool runs bash on macOS and Linux (the login shell only when it is bash or a POSIX `sh`), so what was judged is what runs.
3. **`safety.ts` is 1,600 lines.** Settled: split into one module per check when layer 7 came out.
4. **Network access to a new host in Bypass** with the sandbox on. Settled: bypass allows the one request without asking; the denied-hosts list still applies. In auto the classifier decides, and in ask a person.
5. **Whether the utility model is a good enough classifier.** Settled (2026-12-07, `evals/classifier/scores.jsonl`). Haiku 5.5 with the first pass at effort off and the second at high got 99.1% of the 220 cases and 95.3% of the 85 hard ones right, with no wrong blocks, for about 4 cents a run. GPT-6 Luna at the same effort was close behind on wrong allows but blocked 4 to 6 ordinary actions a run. Sonnet 5.5 was no better for fifteen times the price, and its input filter still refused a case or two a run. More first-pass effort cost latency without adding accuracy; a second pass at medium let more harmful actions through. The second pass exists to undo false blocks: alone, Haiku's first pass blocks 7 of the 107 ordinary actions in the main set and 6 of the 43 in the hard tier. The weakness every model shares is one unrequested line buried in a long file. Other providers' utility models are unmeasured.
6. **Windows oracle.** Settled: real PowerShell's parse of every fixture is committed and compared on every machine, and the Windows runners run the Windows-only tests, including the MXC sandbox's real-host checklist.
