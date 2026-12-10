# Changelog

All notable changes to `@animus-labs/cortex-code` are documented here.

## 0.8.0

- Model pickers open on the newest model of each family. `/model`, `/utility-model`, first-run setup and `/login` list the latest generation of each model family they recognize, with older generations under **More models**. Local Ollama tags are listed as they are.
- `cortex --sandbox <rung>` sets the sandbox for one interactive session (`restricted`, `workspace`, `trusted` or `off`) without changing the saved setting.
- `cortex exec --no-web-fetch` leaves out the built-in WebFetch tool for the run, sub-agents included. Network access through the shell or MCP is unchanged.
- `cortex complete --effort <level>` sets how hard the model thinks before it answers (`off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`). A level the model lacks becomes the nearest it has, and `--usage-file` records the level asked for.
- Fixed: a session now sends its id to the provider as the prompt-cache key (OpenAI's `prompt_cache_key`, for example), in interactive sessions and `cortex exec`, and switching sessions updates it. Before, no key was sent.
- Fixed: `xhigh` effort was dropped. `cortex exec --effort xhigh` was rejected, and a saved default of `xhigh` fell back to `medium` at launch.
- `cortex complete` with no utility model configured now uses the one a session would (the provider's fast model, such as Haiku for Anthropic) instead of the main model.
- `cortex complete --usage-file <path>` writes the provider, the model, the tokens and the cost of the call as JSON, for scripts that need to account for what they spent.
- Three permission modes replace the yes-or-no of yolo: ask, auto and bypass. In **auto** (the default for an interactive session) a safety classifier, a second model that sees what you asked for and what the agent wants to run but none of the agent's own explanation, decides the calls a person used to be asked about: Bash commands that are not proven read-only, writes and reads outside the project, and web fetches. It allows what you asked for and blocks what you did not; a block tells the agent not to look for another route. Edits inside the project run. In **ask** every Bash command that is not proven read-only is put to you, sandboxed or not (a sandbox keeps a command inside the project; it does not stop it deleting what is there). In **bypass** nothing below asks, with three exceptions that go to the classifier first and to you only if it objects: a sensitive location, a destructive command whose target cannot be worked out, and a command that could not be fully read. The floor, sandbox escalation, deleting the project and writes to Cortex's own config behave the same in all three. Choose with `--permission-mode ask|auto|bypass` (starting in bypass prints a warning); in a session, `/permissions` shows the mode and changes it (bypass asks you to confirm first) and Shift+Tab switches between ask and auto. The footer shows the mode. `--yolo` and `/yolo` are gone and say what replaced them. Bypass refuses to start as root outside a container. A default of ask or auto, and extra rules for the classifier, can be set under `permissions` in `~/.cortex/config.json` (`defaultMode`, and `classifier` with `environment`, `allow`, `blockUnlessAsked` and `blockAlways`); a project's config cannot set either, and bypass is never a configured default.
- In auto, the classifier also decides a network host that is not yet allowed. A web fetch is judged each time, since each carries its own URL. A shell connection allows that host for the rest of the session, since the command behind it was already judged and only the host is known. Nothing the classifier allows is saved. In ask you are asked as before; with nobody to ask and no verdict, the host is denied.
- Reads outside the project with the sandbox off: Read, Glob and Grep no longer ask about toolchain folders (system headers and libraries, language runtimes, package caches such as `~/.cargo/registry`, `~/.npm/_cacache`, `~/go/pkg/mod`), at any depth. In auto, once the classifier allows a read from some other folder, the files directly in that folder are readable for the rest of the session without being judged again; subfolders and searches are still judged, and the home folder itself is never remembered. Credential stores still ask you every time. With the sandbox on nothing changes: reads were already broad there.
- `cortex exec` runs in auto when the sandbox is fully enforcing and in ask otherwise, where every ask is refused because no one is there. `--permission-mode auto` asks for auto without the sandbox, which is what the eval adapter now passes instead of `--yolo`. `exec.started` reports the mode in `permissions`, every classifier outcome is an `exec.classifier` line in the JSON stream, and after 3 classifier blocks in a row or 20 in a run the run stops with status `blocked` and exit code 3.
- Each `exec.classifier` line names the tool call it judged (`toolCallId`, as on the call's tool events) and the loop that made it (`loopPath`).
- Switching to another session resets what the classifier remembers you asking for and the folders it allowed reads from. `/clear` does not, since it clears the screen and the agent still remembers the conversation.
- A Bash command Cortex proves read-only (`ls`, `git status`, `grep` inside the project and the like) runs without asking in every mode.
- Deny rules now hold in every mode. `--yolo` used to ignore them.
- Bash permission rules are matched against every command Cortex's parser finds in a script (macOS and Linux). A deny rule such as `Bash(rm *)` now also stops `sudo rm …`, `bash -c 'rm …'`, `eval`, a loop or branch or function body containing it, and `… | xargs rm`; none of those matched before. An allow rule approves a script only when all of it could be read and every command in it has a rule: a rule for `bash -c *` no longer covers what the shell runs, a function call is not covered by a rule for its body, and an exact rule (`Bash(npm test)`) does not cover the same command redirected into a file.
- In auto, a Bash allow rule broad enough to approve anything (`Bash`, `Bash(*)`, `Bash(python *)`, `Bash(npm run *)`, a shell or a wrapper followed by a wildcard) is ignored, since it would switch the classifier off. So is a rule for a bare program with many unrelated subcommands (`Bash(git *)`, `Bash(gh *)`, `Bash(aws *)`), since it would cover a force push or a deploy. Exact rules and narrow ones (`Bash(git status *)`) still apply.
- On Windows and macOS a Bash deny rule matches whatever case the command is typed in (`RM notes.txt`, `remove-item x`), since both find the program in any case. On Windows the rules now also read the commands from the PowerShell parse instead of splitting the text.
- In an interactive auto session, once the classifier has blocked three actions in a row (or twenty in the session), its further blocks are shown to you to decide instead of being final.
- Text sent to a background process with TaskOutput is checked as the shell command it may be. A shell left running in the background used to take any command unread, the catastrophic floor included. Reading a background task's output no longer asks.
- Sensitive locations always ask you, with the sandbox on or off, in yolo too. Writing a place where a file runs later without asking (shell startup files such as `~/.zshrc`, git hooks and git config, `.vscode`, `.claude`, `.mcp.json`, launch agents, folders on `PATH` under home) or reading keys and tokens (`~/.ssh`, `~/.aws`, keychains, browser profiles, shell history, Cortex Code's own `credentials.json`) prompts for that one call, with no "always allow", whether it comes from Write, Edit, Read, Glob, Grep or a Bash command. A deny rule still blocks it without asking. Before, only the sandbox's narrower lists protected them, and only while it was on, so with it off (Linux containers, Windows 10) a Write to `~/.zshrc` in yolo simply ran. `cortex exec` blocks them, since no one can answer. A Bash command that writes into `~/.cortex` or the project's `.cortex` is now blocked outright, as Write and Edit already were.
- Bash commands are judged by Cortex's new command assessment (macOS and Linux). A parsed write into a system directory is blocked in every mode, like the catastrophic floor. A recursive delete of the project, a folder above it or a top-level home folder (`rm -rf .`, `find . -delete`, `rm -rf ~/Documents`), and a destructive command whose target could turn out to be a protected directory (`rm -rf "$DIR"`), always ask a person, for that one call: yolo, the sandbox auto-run and allow rules never approve them, and `cortex exec` blocks them because no one can answer. Before, the first group ran unasked in yolo and the second was refused outright. The permission prompt now says why it is asking (a write outside the project, a command that could not be analysed, `sudo`). A write outside the project can be approved at the prompt and then runs; before, the Bash tool refused it even after approval. A command with any concern no longer counts as read-only.

## 0.7.0

- A local endpoint's model sends its own connection key: the session's `getAuth` answers nothing for `custom` and `ollama`, and Cortex sends the key the model was created with (or a placeholder for a keyless server). The session no longer borrows a key from its current provider's entry, which handed a duplex talker still on a custom endpoint the placeholder instead of its key after `/model` moved the session to a cloud provider.
- Fix a torn or corrupt `~/.cortex/credentials.json` wiping every other provider: it read as empty, and the next write (a token refresh, a login) replaced the file with only its own change. The file is now replaced whole (a temp file renamed over it), so a crash or a concurrent reader never sees half of it, and a file that does not parse is an error that names it rather than an empty store.
- An out-of-credits error (OpenAI `insufficient_quota`, Anthropic "credit balance is too low", OpenRouter's 402) shows an "Out of credits" notice with the provider's own sentence and a pointer to `/model`, instead of the generic error box with the raw JSON body. The session activity file reports its category as `billing`.
- `/compact` compacts now through Cortex's `compactNow()`, whatever the context usage, keeping the most recent messages verbatim, and says what each loop did; a failure changes nothing. Esc cancels it: the memory call it waits on is abandoned, a loop that had not swapped yet stays as it was, and the notice says what each loop did. `/model`'s "compact first" does the same.
- Show memory health in the transcript: one notice when the memory model starts failing, one when it recovers, and one when messages were dropped before memory recorded them.
- Crash checkpoints always include observational memory; they dropped it whenever an observer was running.
- Breaking: `--compaction` is removed (classic compaction no longer exists in Cortex). Sessions saved by older builds, classic ones included, still list and resume. The footer always shows memory, and `/debug` always opens.

- Credentials resolve through Cortex's `ProviderManager.getAuth()` over `~/.cortex/credentials.json`, which is now pi-ai's `CredentialStore`. An OAuth refresh runs under the file's cross-process lock after checking again that it is still due, so concurrent requests and other `cortex` processes refresh a rotating token once; this replaces the in-process single-flight and the retry-on-rotation loop. A waiting writer now waits up to 30 seconds for the lock instead of three quick retries. Kimi Coding and GitHub Copilot OAuth carry their auth header and per-account base URL.
- `cortex -p` completes through Cortex's `completeModel()`, and Cortex Code no longer depends on pi-ai directly.
- Upgrade pi-ai and pi-tui to `1.1.0`, pinned exactly. pi-tui now asks the terminal at startup whether it supports program status reports (OSC 7501); `PI_PROGRAM_STATUS=0` turns that off.
- Windows sandboxing runs on MXC BaseContainer through Cortex instead of the unsigned restricted-token helper. It stays opt-in (`/sandbox workspace`) until validated on a real Windows 11 host. Microsoft's MXC SDK installs with Cortex on Windows (through Cortex's `-win32` variant), so `npm install -g @animus-labs/cortex-code` is the whole install; nothing else is needed.
- Upgrade pi-ai and pi-tui to `0.87.1`.
- Start a provider with no chosen model on that provider's own default from Cortex. A provider missing from the old defaults table used to fall back to the Anthropic model id, which it does not serve; a provider with no catalog (Ollama without a stored model) now asks for a model instead.
- Fix permission prompt ordering: tool and network asks now take the prompt lock in arrival order, so a stream of network asks can no longer starve a waiting tool ask, and a late or repeated lock release can no longer free another prompt's lock.

## 0.6.0

- Use Cortex's native Ollama integration for interactive sessions and `complete`, with context allocation settings and runtime diagnostics. Existing Ollama credentials remain supported; the server must run Ollama `0.15.0` or newer.
- Require Cortex `^0.6.0`, including its built-in sandbox implementation. Delegate sandbox policy, initialization, network wiring, and cleanup to Cortex.
- Add optional duplex mode through `--duplex` and `agentMode`; the CLI keeps single-loop mode as its default.
- Add OS sandbox integration, `/sandbox`, enforcement status, network-access prompts, and per-command escalation. macOS/Linux default to the workspace policy; Windows containment remains opt-in and requires a separately supplied helper binary.
- Harden in-process file permissions, protected configuration paths, credential handling, and per-session temporary directories. Add `sandbox.requireEnforcement` to refuse shell execution when containment is unavailable.
- Fix OAuth refresh races, custom-endpoint credential isolation, setup input and repainting, and internal-tag display.
- Upgrade pi-ai and pi-tui from the published `0.80.3` baseline to `0.85.1`. Default rendering behavior is unchanged; pi-tui no longer reads `PI_HARDWARE_CURSOR` or `PI_CLEAR_ON_SHRINK`, and its redraw debug variable is now `PI_TUI_DEBUG_REDRAW`.
- Breaking: session files moved to a composite artifact, and the move is one-way.
  A session now saves as `state.json`, which carries the session log, both
  agent loops' histories, observational memory and per-loop usage. The old
  pair (`history.json` plus `observations.json`) is still read, so existing
  sessions resume untouched, but sessions written by this version are not
  readable by an earlier build: downgrading and running `/resume` on one
  reports "Session not found". The durable `transcript.jsonl` is unaffected
  and stays readable by anything.
- Sessions are written to disk at startup and at every turn boundary, so a
  crash during a long task no longer loses the session.

## 0.5.0

- Show compact in-place retry status and surface error cause details.
- Answer permission prompts out of band through a control file.
- Show edited file paths under collapsed change groups.
- Add durable session transcript logging.
- Collapse tool display into a borderless activity stream.
- Add a lightweight complete command.
- Rebrand the TUI and OAuth callback page.
- Bundle brand assets through `tsup` and declare the `pi-ai` dependency.
