# @animus-labs/cortex-code

Terminal-based coding agent built on `@animus-labs/cortex`.

## Install

```bash
npm install -g @animus-labs/cortex-code
```

This installs both `cortex` and `cortex-code` commands. `cortex` is the primary command, and `cortex-code` is provided as an explicit alias.

## What It Does

Cortex Code is an interactive CLI coding agent. It uses Cortex's agentic loop, built-in tools (Bash, Read, Write, Edit, Glob, Grep), and provider management to help you work with codebases from the terminal.

## Usage

```bash
# Start an interactive session
cortex

# Equivalent explicit command
cortex-code

# Resume a previous session
cortex --resume

# Use a specific model
cortex --model claude-sonnet-4-20250514

# Start in ask mode (you approve edits and commands); auto is the default
cortex --permission-mode ask

# Run the talker/reasoner duplex agent for one session
cortex --duplex

# Use the inline display (terminal scrollback) for one session
cortex --inline

# Skip the startup check for a newer version
cortex --no-update-check
```

## Display

Cortex Code runs fullscreen by default: it takes over the terminal window,
scrolls the conversation itself, and keeps the editor and footer pinned to the
bottom. Scroll with the mouse wheel or trackpad, PageUp/PageDown, or
Ctrl+Home/Ctrl+End; search the conversation with Ctrl+Shift+F; drag to select
and copy text. Tool calls fold into one line per stretch of work; click it to
see each call, and click a call for its output. The footer is clickable too:
click the model, effort, sandbox, token count, or memory to open its menu. When you exit, the
conversation is printed to your terminal so it stays in the scrollback.

The inline display leaves everything in your terminal's own scrollback instead,
so your terminal handles scrolling, selection and search. Switch between them
any time with `/settings` (the change applies immediately and becomes your
default), or for one session with `--inline` / `--fullscreen`. The saved
default lives under `display` in `~/.cortex/config.json`:

```json
{ "display": { "mode": "fullscreen", "scrollbar": "auto", "copyOnSelect": true } }
```


## Agent Mode

Cortex Code runs a single reasoner loop (`passthrough`) by default. The
alternative, `duplex`, puts a fast talker model in front of a persistent
reasoner so the session can answer a question or take a correction while the
reasoner is still working, instead of queueing it behind the task.

Passthrough is the default because a coding CLI streams the reasoner's tool
calls live, so there is little dead air for a talker to fill, and duplex adds a
second model between what you typed and the loop holding the tools. Opt in per
session with `--duplex`, or for good with `"agentMode": "duplex"` in
`~/.cortex/config.json` (or the General tab of `/settings`); `--no-duplex`
overrides the config key for one session. `/status` names the mode in force,
and the footer badges `duplex` while it is on.

Duplex needs a distinct fast model to be worth anything. On a provider whose
models cannot be enumerated (a custom endpoint, or Ollama) the talker falls
back to the primary model, which delivers none of the benefit; that shows up as
a `†` in the footer, with the reason under `/status`.

## Updates

Cortex Code checks npm for a newer version on startup (at most once a day) and
shows a prompt to update or skip. Skipping is remembered per version: the prompt
returns only when a newer version ships, while a subtle banner line keeps
reminding you. Update any time from inside a session with `/update`, or disable
the check with `--no-update-check` or `"updateCheck": false` in
`~/.cortex/config.json`.

## Settings

`/settings` opens one panel with three tabs (Tab or the arrow keys switch):

- **Display**: fullscreen or inline, scrollbar, copy on select. Applies
  immediately.
- **General**: terminal title (dynamic, static, or off; applies immediately),
  the startup update check, and the agent mode (passthrough or duplex). The
  last two take effect next session.
- **Model**: provider, model, utility model, effort, and context window. Each
  row shows what's in force and opens the same picker as its slash command.

Display and General changes are saved to `~/.cortex/config.json` as your
defaults, changing only that key. Those keys (`display`, `terminalTitle`,
`updateCheck`, `agentMode`) are read from the global config only, so a
project's `.cortex/config.json` can't override what you picked.

## Features

- Interactive terminal UI with streaming responses, fullscreen or inline
- Session persistence and resume
- Multi-provider support (Anthropic, OpenAI, Google, Ollama)
- File editing with diffs, syntax highlighting, and permission controls
- Skill system for extensible capabilities
- Startup update notifications with one-keystroke upgrade

## Requirements

- Node.js 24+

## License

MIT
