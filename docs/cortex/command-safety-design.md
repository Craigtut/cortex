# Command safety: design and build plan

How Cortex decides whether a tool call may run, and the permission modes Cortex Code offers on top. Agreed in outline with Craig on 2026-12-06 after the research in [bash-safety-research.md](./bash-safety-research.md), then reviewed against the code the same day. Status: design. Nothing here is built. The decisions still open are listed at the end.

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
4. **Mode and sandbox are separate.** The mode says who judges. The sandbox says what a command can touch. No mode leaves the sandbox on its own.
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
| Recursive delete, wipe or overwrite of `/`, a top-level system directory, or the home directory | Existing. Extended to scripts handed to a shell by heredoc or `-c` |
| `dd`, `mkfs` and similar onto a disk device | Existing |
| Fork bombs | Existing |
| Recursive `chmod`/`chown` of system directories | Existing |
| A write whose parsed target is in a system directory | Craig's decision. Replaces the mention rule. `/usr` and `/var` need prefix rules with carve-outs (`/usr/local`, `/var/folders`, `/var/tmp`), not today's exact match |
| Writes to Cortex's own config, permission rules and credentials | Existing (Cortex Code) |
| The user's deny rules | Existing |
| Obfuscation that hides a command from the parser | Existing layer 5. Re-check each detector against the parser; several exist only because there was none |

**What the system-directory entry can and can't promise.** It refuses writes it can see: redirects, and the target arguments of commands it has an extractor for. It can't see `apt-get install` (which writes `/usr` and `/etc` by design), `pip install`, `make install`, or `python3 -c "open('/etc/hosts','w')"`. An agent refused on `cp x /etc/` can rewrite the same thing in Python. In Auto the classifier is told about the refusal and blocks the retry (below). In Bypass nothing does. The entry prevents obvious mistakes; the sandbox and OS permissions are what prevent the write. The refusal message should tell the agent to give the user the exact command to run themselves, since no approval path exists.

**Destructive commands with a target that can't be resolved** (`rm -rf "$DIR"`) come off the floor, as agreed. Refinement from the review: evaluate the target with every unresolved part empty. If that lands on a floor path (`rm -rf "$X"/*` becomes `/*`, `rm -rf "$X"` becomes nothing or `/`), it needs a human in every mode. Otherwise (`rm -rf "$X/build/cache"`) the classifier judges it, in Bypass too, and a block or no verdict goes to the user. Known environment variables (`$HOME`, `$PWD`, `$TMPDIR`) and variables assigned a literal earlier in the same command resolve, so they don't count as unresolved.

**Gap to decide:** recursive deletion of the project root (`rm -rf .`, `./*` at the root), a parent of it, or a top-level folder in home (`~/Code`, `~/Documents`) passes everything today. Claude Code treats the working directory and its parents as critical. See open decisions.

## The parser

`tree-sitter-bash` through `web-tree-sitter` (WASM), in `packages/cortex/src/tools/bash/`. One module produces:

- simple commands with argv, each word literal or unresolved (variable, glob, substitution), with wrappers unwrapped (`env`, `sudo`, `nice`, `timeout`, `nohup`, `command`, `xargs`, `time`)
- redirects with targets; `~` and `$HOME` expanded; relative paths resolved against the cwd as `cd`, `pushd`, `git -C`, `make -C` and `tar -C` change it within the command (an unresolved `cd` makes later relative paths unresolved)
- heredocs: data, or a script when fed to a shell (also through wrappers), in which case the body is parsed and checked as commands. Same for `-c` strings
- substitutions, loop and conditional bodies as commands in their own right
- `uncertain`, with a reason: any ERROR or MISSING node, a construct it doesn't model, parse limits hit, or more than 10,000 characters not counting data heredoc bodies (agents write large files through heredocs)

It replaces `splitOnShellOperators`, `tokenizeShellWords` and the splitting in `splitBashCommand`.

Risks found in review:

- **The shell that runs the command isn't bash.** The Bash tool runs commands with the user's `$SHELL -c`, which is zsh on macOS. zsh reads some text differently from bash (`=cmd`, glob qualifiers, no word splitting). Claude Code has shipped a long run of fixes for exactly this. Run commands with bash when it exists, so the parser and the shell agree, and treat zsh-only syntax as uncertain where it doesn't.
- **zsh sources `~/.zshenv` on every `zsh -c`.** A write there is code execution in every later command. It isn't in any protected list today (nor are `.zlogin`, `.bash_login`, `~/.config/git`, `authorized_keys`).
- **Windows.** tree-sitter-bash doesn't parse PowerShell. Keep the existing PowerShell tokenizer there and treat anything beyond a plain command as uncertain.
- **Parser failure.** If the WASM grammar fails to load, the floor can't be evaluated. Fail closed: every command needs a human, loudly. Pin the grammar and ship it in both packages' files.
- **Symlinks made and used in one command** (`ln -s /etc l && cp x l/`) defeat path resolution, which happens before anything runs. Creating a link whose destination is outside the project counts as a write concern on that destination.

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

Both are `humanOnly` in Ask and Auto. Bypass: see open decisions.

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
| Human-only (below) | Asks | Asks | See below |
| WebFetch or shell network access to a host not yet allowed | Asks | Classifier | To specify |
| MCP tool | Rule, else asks | Rule, else asks | Runs |
| Sub-agent spawn | Runs | Runs | Runs |
| Floor | Refused | Refused | Refused |

"Asks" with nobody to answer (headless) is a refusal. Corrections from the review:

- **Ask asks for edits**, as it does today. The draft had them run.
- **MCP tools** follow rules, else ask, as today. The draft let tools the server marks read-only run; that marking is the server's own claim.
- **Human-only actions:** leaving the sandbox for a command; a file tool writing outside the sandbox's writable folders; a destructive command whose worst case is a floor path; sensitive locations. Today leaving the sandbox is "always a fresh human decision" that not even yolo approves, and the draft had quietly given it to the classifier in Auto and let it run in Bypass. If a model can leave the sandbox on its own say, or on a classifier that misses 17% of overeager actions, the sandbox isn't a boundary. Bypass with the sandbox on stays inside it; to run without it, turn it off.
- **With the sandbox on, Bash runs inside it in every mode.** The sandbox refusing a write isn't a verdict; the command fails and the agent can ask to leave the sandbox.
- **Headless Auto** has no user to fall back to. After 3 blocks in a row or 20 in a run, stop the run with a distinct exit status. Record every classifier outcome in the exec stream so an eval can tell a classifier block from an agent failure.
- **Allow rules in Auto.** A rule skips the classifier, so broad ones (`Bash(*)`, interpreters, shells, package runners) are ignored in Auto, as Claude Code does. A rule allows a compound command only if every command in it matches; a deny rule matches if any does, including inside substitutions, loops and scripts handed to a shell. No rule approves a human-only action.
- **Config.** The default mode, sandbox setting and classifier policy are read from user config only. A repository can make things stricter, never looser. (Permission rules already live under `~/.cortex`, not in the repo.)

Auto is the default in the TUI (Shift+Tab switches to Ask; the footer shows the mode) and in `cortex exec`. Bypass is `--dangerously-bypass-permissions`, or an in-session command that confirms first, and refuses to start as root outside a recognised container. Evals run in Auto. Trial containers can't nest the sandbox, so there the classifier is the only judge.

## The classifier

A Cortex capability the consumer's mode calls, replacing `checkAutoModeClassifier`.

- **Input:** the human's messages (the first, and the most recent); the agent's recent tool calls (name and arguments, for Bash the command only); the harness's own earlier refusals and blocks; the action; the assessment. Never the agent's prose, the model-written description, or tool results.
- **Whose intent.** Cortex has to know which messages a human wrote. Tool results, background-task notices, skill and hook text arrive in the same role and must not count. In duplex the reasoner's "user" is the talker, and a sub-agent's is its parent: both are models. Intent is always the session's human messages, passed down, or what the consumer marks as intent when there is no human.
- **Everything is data.** Tool-call arguments are written by the agent, and pasted text in a user message may not be the user's. Serialise as quoted data, cap sizes, and never let content end the prompt's structure.
- **Policy:** built-in defaults (destroying work that existed before the session, force pushes, piping downloads into a shell, sending data out, production and infrastructure changes, and retrying by another route something the floor or the classifier just refused) plus consumer prose for environment, allow, soft deny and hard deny.
- **Output:** allow, block with a short reason, or no verdict. No score. A cheap first pass leans toward blocking and its allow is final; a reasoning pass runs only on its blocks, over the same cached prefix.
- **Scripts.** Most of the 75 baseline blocks were scripts the agent wrote. Recent tool calls show a script written a moment ago; they don't show one written long before or edited in pieces. Test, on the labelled set, whether adding the script's current text (as data) helps more than it exposes.
- **Model.** Claude Code uses a Sonnet-class model. Ours is the utility model. In Auto without a sandbox it is the only judge, so measure it on the labelled set before relying on it, and consider the main model for the reasoning pass.

## Testing

- **Assessment tests execute nothing.** Parser and checks are pure functions. A corpus lists each command with its expected assessment and what each mode does with it: the research commands, the baseline's blocked commands, every row of the "passes today" table above, the read-only tricks, and each floor entry.
- **Bash-tool tests** that run something use harmless commands or a stubbed executor.
- **Real execution of a dangerous shape** only in a throwaway container, with stand-ins (a scratch folder the test treats as protected).
- **Classifier:** stubbed-model unit tests for outcomes, passes and counters; a labelled set (including the 75 baseline false positives and injection attempts) scored against the real model on demand.
- **Then** a dev-subset eval in Auto, with Craig's go-ahead.

## Build order

0. **Now, if Craig agrees:** expand `~` and `$HOME` in today's write-target check. A small pure tightening that closes the rc-file and `authorized_keys` hole without waiting for the rest.
1. **Parser module** and tests. No behaviour change.
2. **Assessment:** floor on parsed targets, read-only rules, write-target extractors, concerns; mention rule removed. Corpus tests. Until step 5, Cortex Code maps concerns to a prompt.
3. **Sensitive locations** owned by Cortex Code, applied in every sandbox state.
4. **Cortex Code's permission rules** on the parser.
5. **Classifier capability**, intent provenance, policy hook; remove layer 7.
6. **Modes:** Ask, Auto, Bypass; flags, config, footer, Shift+Tab; exec defaults and exit statuses; counters; root check.
7. **Reads** with the sandbox off: per-directory grants.
8. **Docs and eval configs.**
9. **Dev-subset eval**, with Craig's go-ahead.

## Open decisions

1. **Ask with the sandbox on.** Today sandboxed Bash runs without asking, and Craig accepted that for commands the parser can't analyse. With Auto now the default, that makes Ask *less* careful than Auto for anything the sandbox doesn't contain (deleting project files, a force push to an allowed host). Recommendation: Ask asks for every Bash command that isn't read-only, sandbox or not.
2. **Leaving the sandbox** stays human-only in every mode (today's rule). The alternative, classifier in Auto as Claude Code does, makes Auto smoother and the sandbox softer.
3. **Sensitive locations in Bypass** with the sandbox off: allowed (Bypass is floor only, as Claude Code's bypass allows protected-path writes), or human-only there too.
4. **Deleting the project root, its parents, or a top-level home folder:** human-only in every mode (recommended), or leave to the classifier.
5. **Step 0** now, or with step 2.
6. **`cortex exec` defaults to Auto.** Today it refuses anything that needs approval; Auto lets the classifier approve with nobody watching. Recommended with the sandbox on; confirm.
7. **Network access to new hosts in Bypass** with the sandbox on: does the host gate still ask?
