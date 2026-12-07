# Cortex Code: TUI Design

This document defines the visual design, layout, and interaction patterns for the Cortex Code terminal interface. All designs are built within pi-tui's capabilities: line-based components, vertical and horizontal stacks, ANSI truecolor styling, overlay-based dialogs, and (in fullscreen) mouse input.

## Brand

**Primary color**: Neon teal (`#00E5CC`)
**Secondary color**: Muted teal (`#008577`) for borders and less prominent elements
**Accent color**: Warm amber (`#FFB347`) for warnings, costs, and attention items
**Error color**: Coral red (`#FF6B6B`)
**Success color**: Green (`#4ADE80`)
**Muted text**: Dim gray (`#6B7280`)

The overall aesthetic is dark terminal with neon teal accents. Clean, minimal, slightly playful.

## Screen Layout

Cortex Code has two display modes. Fullscreen is the default; `/settings` switches between them live, `--fullscreen` / `--inline` pick one for a session, and the `display` key in `~/.cortex/config.json` holds the saved default.

- **Fullscreen** (pi-tui `TuiAltScreen`): the alternate screen. The transcript fills the window and scrolls inside Cortex Code; the dock (activity, spinner, prompt, editor, footer) is pinned beneath it. Mouse wheel and trackpad scroll, the scrollbar can be dragged, text selection copies to the clipboard, links open on click, and tool rows expand on click. On exit the transcript is printed to the main screen, so the conversation stays in the terminal's scrollback.
- **Inline** (pi-tui `TuiMainScreen`): the main screen. Everything flows into the terminal's own scrollback, and the terminal owns scrolling, selection and search.

```
fullscreen                                   inline
┌──────────────────────────────────────┐     (terminal scrollback)
│ banner                               │     banner
│ ...                                  │     ...
│ transcript (scrolls)              ┃  │     transcript
│ ...                               ┃  │     activity
│                 ↓ Jump to latest     │     spinner
├──────────────────────────────────────┤     prompt
│ activity / spinner / prompt          │     editor
│ editor                               │     footer
│ footer                               │
└──────────────────────────────────────┘
```

### Regions

Both modes mount the same component instances; only their placement differs. No component knows which mode it is in. `src/tui/screen/chat-layout.ts` is the one place that decides placement, and `src/tui/screen/tui-host.ts` owns the live screen and switching.

| Region | Content | Fullscreen | Inline |
|--------|---------|------------|--------|
| `transcript` (`chatContainer`) | Banner, messages, tool rows, notifications | Scrolls in a `ScrollView` that follows new output | First in the stack |
| `activity` | Running sub-agents, connection retry line | Pinned dock | After the transcript |
| `status` | Working spinner | Pinned dock | After activity |
| `prompt` | The active permission or network prompt | Pinned dock, so it stays visible while scrolled | Just above the editor |
| `editor` | Multi-line input (pi-tui Editor) | Pinned dock, keeps at least 3 rows | After the prompt |
| `footer` | Status bar (effort, sandbox, model, tokens) | Pinned dock | Last |

On a short terminal the dock regions above the editor give up rows first.

### Running subagents

The activity row shows how many subagents are running. In fullscreen, click the count to expand the list, then click a task to open its details. In either display mode, press Ctrl+G to browse the list, use Up and Down to select a task, and press Enter to open it.

Each row shows the task's assignment, shortened task ID, and current tool or tool count. The detail view shows the full assignment, tool activity, and the latest message the subagent has produced. If the task finishes while the view is open, the result appears there and the task leaves the running list. Esc closes the view and returns to the main conversation. Completed results stay in their transcript work blocks.

## Header (Startup Banner)

Rendered once on session start. Uses Unicode block characters with neon teal (`#00E5CC`) coloring for the "CORTEX" wordmark, with "code" in muted teal to the right or below. Below the banner:

```
v0.1.0
Project: cortex
Branch: main
/help for commands
```

The header scrolls away as conversation progresses. Screen real estate is precious during active work.

## Footer (Status Bar)

Always visible at the bottom. Composed as a single line using manual string padding to simulate columns:

```
 build │ anthropic/claude-sonnet-4-6    12.4k/200k tokens   main
 ╰ mode  ╰ provider/model               ╰ context usage     ╰ git branch
```

Layout (left to right):
- **Mode**: current mode name (e.g., `build`), styled with teal background as a badge
- **Model**: `provider/model-name`, plain text
- **Token usage**: `used/limit tokens` showing current context consumption. Color shifts from green to amber to red as usage increases (thresholds at 50%, 75%, 90%)
- **Git branch**: current branch name, right-aligned

When the active provider's login is expired or missing, the model is replaced by the fix, in red: `anthropic login expired · /login` (`login expired · /login` on narrow terminals). A login whose end is known and falls within 24 hours keeps the model and adds a countdown: `anthropic/claude-opus-5-5 · login expires in 5h`. The check runs in the background at startup and after a provider switch (which `/login` always ends in); requests keep it current in between, and a notification says it once per prompt however many calls hit the dead login. Anthropic and OpenAI logins renew themselves with no stated end, so they never get the countdown, only the expired state once a refresh is refused.

The permission mode follows the mode badge. Ask and auto are muted (`ask mode`, `auto mode`), a fact about the session, and give their width up on a narrow terminal along with the effort badge. Bypass is loud, bold amber with an icon, and stays until the minimal layout, like the sandbox badge, because almost nothing is being checked:

```
 build  ⚡ bypass │ anthropic/claude-sonnet-4-6    12.4k/200k tokens   main
```

Shift+Tab in the editor switches between ask and auto. It never reaches bypass, which only `/permissions bypass` (after a confirmation) or the flag turns on.

Changing a setting the footer shows (permission mode, effort, model, context window) posts nothing to the transcript: the footer is the confirmation. Only what the footer cannot say gets a notice, such as a failed switch or effort clamped to what the model supports.

In fullscreen, each setting the footer shows opens its menu on click, the same as typing the command:

| Segment | Opens |
|---------|-------|
| `auto mode`, `ask mode`, `⚡ bypass` | `/permissions`, which shows the mode and what each one does |
| `duplex` | `/settings general`, where agent mode lives |
| `E:High` | `/effort` |
| `sandbox: workspace` | `/sandbox`, the rung picker |
| `provider/model` | `/model` |
| `†` | `/status`, which explains the degraded setting |
| `anthropic login expired · /login`, `login expires in 5h` | `/login` |
| `12.4k/200k tokens` | `/context-window` |
| `mem 3.2k` | `/memory` |

The mode badge and branch are plain text, so they stay selectable.

Hovering a clickable part underlines it and asks the terminal for a pointing-hand cursor (OSC 22; terminals without it ignore the request). The same applies to the transcript's clickable parts: a work block's line, a call's header inside an expanded block, and a notice whose action names a command (`run /login to reconnect` runs `/login`). One `HoverTracker` (`tui/pointer-hover.ts`) owns the hover. A component claims it when the pointer moves over one of its clickable parts. pi-tui never reports the pointer leaving, so the fullscreen layout's root clears the hover on any move nothing else claimed. Under tmux, zellij, and screen, pi-tui doesn't track plain pointer motion, so clicks still work there but nothing highlights.

## Input Editor

The pi-tui Editor component handles multi-line input with emacs-style keybindings (Ctrl+A/E/K/Y, word movement, undo/redo, bracketed paste). The editor sits between two horizontal rule borders.

**Key bindings:**
- **Enter**: Submit message (single-line input)
- **Shift+Enter** or **Ctrl+J**: New line (multi-line input)
- **Up arrow** (on empty input): Recall previous message
- **Escape**: Cancel current input / close overlay
- **`/`** (as first character): Open slash command picker

## Conversation Transcript

The main scrollable area. Messages are rendered as a vertical sequence of styled blocks.

### User Messages

```
─── You ──────────────────────────────────────────────────────────
Can you refactor the auth module to use async/await?
```

A thin horizontal rule with "You" label in teal, followed by the message text in the default terminal color.

### Assistant Messages

```
─── Cortex ───────────────────────────────────────────────────────
I'll refactor the auth module. Let me start by reading the current
implementation.

  Read src/auth/index.ts ✓
  ╰ 142 lines

Looking at the code, the main changes needed are...

[markdown rendered content with syntax highlighting]
```

A thin horizontal rule with "Cortex" label in teal, followed by streaming markdown content. Tool calls and results appear inline within the assistant's response.

### Tool Calls

Tool calls do not get rows of their own. Every call between two pieces of agent prose folds into one **work block** (`tui/renderers/work-block.ts`), a single line that says the agent is busy and roughly what it has done. Agent narration between calls stays visible as ordinary text, and closes the block; the next call starts a new one.

**While working**, the line names the current action (present tense while a call runs, past tense between calls) and tallies the stretch so far:

```
⋯  Running npm view pi-ai versions                 read 7 files, 6 searches, ran 4 commands (1 failed)
```

**Once settled** (prose follows, or the turn ends), it becomes one summary line, with the elapsed time when it took a second or more:

```
●  Read 7 files, 6 searches, ran 4 commands (1 failed), changed 2 files +40 -12  1m 33s
```

The tally (`tui/renderers/work-tally.ts`) has a fixed order: reads (distinct files), searches (Grep, Glob), commands (Bash), fetched pages (WebFetch), changed files (Edit, Write, UndoEdit, distinct files, with diff totals), agents (SubAgent), and other tools (MCP, TaskOutput). A failed call, including a command that exited non-zero and a refused edit, adds `(N failed)` to its part. Nothing else about a failure is shown at this level.

**Three levels**, each one expand deeper. Ctrl+E toggles the latest block, Ctrl+Shift+E toggles every block, and in fullscreen a click works on either level:

1. The block line above.
2. One header line per call (the per-tool renderer's header: `Ran npm view …  exit 1  2.1s`, `Read src/a.ts`), still without output.
3. A call's own output: the full renderer view (command output, a diff, matches), from clicking its header.

Failure output and diffs are deliberately two expands deep: the agent usually recovers from a failed command on its own, and edits are the agent's work, not something to watch land.

### Sub-Agent Display

```
  ⠋ Agent(explore codebase structure)
  ├─ Glob(**/*.ts) ✓  42 files
  ├─ Read src/index.ts ✓
  └─ Grep(export class) ✓  12 matches
```

Tree-drawing characters show nested tool calls within the sub-agent. The top line shows the sub-agent description with a spinner while running. Child tool calls appear as tree nodes with their own status indicators. When completed:

```
  Agent(explore codebase structure) ✓  [6 tools, 3.2k tokens]
  ╰ Found 12 exported classes across 42 TypeScript files
```

Collapses to a summary. Expandable for the full tree.

### Notices

Notices (errors, warnings, command output such as `/help` or `/sandbox status`) are drawn by `tui/notice.ts`. The severity glyph sits in the same column as a work block's dot, and text starts in column 3, like a work block's:

```
⚠  Memory model failing · The memory model did not answer within 60000 ms. Recent messages
   stay in context until it recovers; if the context fills first, a Memory gap notice says
   what was dropped.
✕  anthropic login expired · run /login to reconnect
```

- A one-line message joins the title as detail, followed by an accented call to action when there is one. Wrapped lines hang at the text column, never under the glyph.
- A multi-line message is a body under the title at the same column. Its shared indent is removed and its own layout kept.
- A notice has no padding rows. There is one blank line before it, except that one-line notices stack with no gap. A notice with a body gets a blank line after it too.
- The glyph's color is the severity: `✕` error, `⚠` warning, `•` info, `✓` success. The title takes the same color, and the rest is muted. When a caller doesn't pass a severity, it is guessed from the title, plus the message when the message is one line. A report body ("Denied reads: 16 paths") never makes a notice look like a failure.

## Permission Prompts

Rendered in the prompt region directly above the editor. Uses a top-border box with clear visual hierarchy: the tool name is a header, the specific action is visually distinct below it.

### Bash Tool

```
  ─── Permission Required ────────────────────────────────────────
  Bash
  npm install express

  ▸ Allow
    Always allow  npm *
  ──
    Deny
```

### File Edit Tool

```
  ─── Permission Required ────────────────────────────────────────
  Edit
  src/auth/index.ts (lines 42-58)

  ▸ Allow
    Always allow  src/auth/*
  ──
    Deny
```

### Web Fetch Tool

```
  ─── Permission Required ────────────────────────────────────────
  WebFetch
  https://api.github.com/repos/owner/repo/pulls

  ▸ Allow
    Always allow  api.github.com
  ──
    Deny
```

For WebFetch, the "always allow" pattern keys off the **domain** (not the full URL). This means allowing `api.github.com` permits all requests to that domain. Subdomains are distinct: allowing `api.github.com` does not allow `github.com`.

### Layout Principles

- **Tool name as header**: the tool name (`Bash`, `Edit`, `WebFetch`) is displayed prominently on its own line, styled bold in the default text color
- **Action on its own line**: the specific command, file path, or URL is displayed below the header in a monospace/code style, giving it clear visual weight
- **Option grouping**: Allow and Always Allow are grouped together (the permissive actions). Deny is separated below with a thin divider line. This reduces accidental denials.
- **Arrow-key navigation**: up/down to select, Enter to confirm
- **Pattern editing**: when the cursor is on "Always allow," the pattern is editable inline. The user can accept the suggested pattern or type a custom one.

### Pattern Generation by Tool

| Tool | Pattern Source | Example |
|------|---------------|---------|
| Bash | First token as prefix (two tokens for package managers) | `git *`, `npm run *` |
| Edit | Directory glob from the file path | `src/auth/*` |
| Write | Directory glob from the file path | `src/components/*` |
| Read | Directory glob from the file path | `docs/*` |
| Glob | The glob pattern itself | `src/**/*.ts` |
| Grep | Tool-wide (no meaningful sub-pattern) | `Grep` (all grep) |
| WebFetch | Domain extracted from the URL | `api.github.com` |
| SubAgent | Tool-wide | `SubAgent` (all sub-agents) |

The user can always edit the pattern. The suggestions are just sensible defaults.

### Prompt Behavior

- The prompt sits in the dock, not the transcript: in fullscreen the user can scroll the transcript for context while the prompt stays in view
- Escape dismisses the prompt and denies the action (same as selecting Deny)
- Only one permission prompt is active at a time (queued)

### MCP Elicitation

An MCP server can ask the user for input in the middle of a tool call (see [mcp-integration.md](../cortex/mcp-integration.md#elicitation)). The request shows in the same prompt region and waits its turn behind tool and network prompts (one shared lock, `mcp/elicitation.ts`). The header always names the server.

A **form** goes one field at a time: an intro (Answer or Decline), then each field, then a review (Submit, Start over, Decline). Strings and numbers are typed and checked against their type, format and bounds before moving on; booleans and single enums are a select list; multi-select arrays are a checklist (Space toggles). Defaults are prefilled, and optional fields can be left empty.

```
  ─── MCP Input Request ────────────────────────────────────────
  MCP server "github" is asking for input
  Pick a repository to link.

  Repository * (1/2)
  owner/name
 › octo/app

  Enter to continue · Esc to cancel
```

A **URL** shows the host prominently and the full URL. Nothing is opened or fetched unless the user picks "Open in browser", which opens it with the platform opener (no shell).

```
  ─── MCP Browser Request ────────────────────────────────────────
  MCP server "stripe" wants you to open a page in your browser
  Connect your account

  Host: connect.stripe.com
  URL:  https://connect.stripe.com/oauth?x=1

 → Open in browser
   Decline
```

Esc cancels at any step. If the server withdraws the request or the tool call is cancelled, the prompt disappears and the server gets `cancel`. Everything the server sends is stripped of terminal escapes before it is drawn.

## Slash Command Picker

Triggered when the user types `/` as the first character in the input editor. Renders as an overlay anchored to `bottom-left`, positioned just above the editor:

```
  ┌─────────────────────────────────────────┐
  │  /co                                    │
  │                                         │
  │  /compact    Trigger context compaction │
  │  /cost       Show token usage and cost  │
  │                                         │
  └─────────────────────────────────────────┘
```

- Shows up to 8 commands at a time, scrollable
- Fuzzy-filtered as the user types after `/`
- Each row: command name (teal) + description (muted)
- Enter to select, Escape to dismiss
- Skills from `.cortex/skills/` appear in the list with a `skill` tag

## Model Selector (`/model`)

Opens an overlay showing both model tiers:

```
  ┌─────────────────────────────────────────────────┐
  │  Model Selection                                │
  │                                                 │
  │  ▸ Primary model    claude-sonnet-4-6           │
  │    Utility model    claude-haiku-4-5 (auto)     │
  │                                                 │
  └─────────────────────────────────────────────────┘
```

**Primary model**: selecting this shows a model picker listing all available models across connected providers. Changing the primary model also re-resolves the utility model automatically.

**Utility model**: selecting this shows models filtered to the same provider as the primary (utility must match the primary's provider). An "(auto)" option at the top restores the default resolution:

```
  ┌─────────────────────────────────────────────────┐
  │  Utility Model (Anthropic)                      │
  │                                                 │
  │  ▸ Auto (claude-haiku-4-5)                      │
  │    claude-haiku-4-5                             │
  │    claude-sonnet-4-6                            │
  │    claude-opus-4-6                              │
  │                                                 │
  └─────────────────────────────────────────────────┘
```

The "(auto)" label in the top-level view indicates the utility model was auto-selected, not manually set. If the user has overridden it, just the model name shows without "(auto)". Changing the primary model resets a manual utility override back to auto.

The footer updates immediately to reflect the new primary model.

## Context window selector

`/context-window` opens a picker with the default budget and explicit budgets in 10% increments of the active model's capacity.

```
  ┌─────────────────────────────────────────┐
  │  Context Window Limit                   │
  │                                         │
  │  ▸ Default ← current                    │
  │    20k   (10%)                          │
  │    40k   (20%)                          │
  │    60k   (30%)                          │
  │    80k   (40%)                          │
  │    100k  (50%)                          │
  │    120k  (60%)                          │
  │    140k  (70%)                          │
  │    160k  (80%)                          │
  │    180k  (90%)                          │
  │    200k  (100%)                         │
  │                                         │
  └─────────────────────────────────────────┘
```

The default is the lesser of 500,000 tokens and model capacity. Select 100% to use the full window for this session, or select Default to restore the cap. The footer shows the effective budget.

## Error Recovery

All errors follow three principles: show inline in the transcript, auto-recover where possible, and only prompt the user when manual action is required.

### Tool Execution Failure

No special UI. The model sees the error and decides what to do next.

```
  Bash(npm test) ✗
  ╰ Exit code 1: 3 tests failed
```

Red X and error summary. The agent continues its turn and can retry, try a different approach, or ask the user for guidance. No user intervention needed.

### Transient model failures

Cortex automatically retries network failures, provider errors, and rate limits. The first three default waits are roughly 1, 2, and 4 seconds. Short waits keep the normal spinner. A wait of ten seconds or longer shows the reason and countdown immediately, even on the first retry if the provider asks for a long delay.

```
  ⟳ Network error · retry in 15s (4/26)
```

The countdown updates in place. Esc cancels the wait. Cortex keeps retrying through a longer outage, with the default backoff eventually reaching ten minutes between attempts.

```
  ✕ Network error · gave up after 26 retries · send a message to retry
```

### API Authentication Error (401 / 403)

Credentials have expired or been revoked. Inline error with guidance:

```
  ─── Authentication Error ───────────────────────────────────────
  Anthropic credentials expired.
  Run /login to reconnect.
```

The user runs `/login`, which opens the provider setup flow as an overlay (see `/login` flow below). After re-authenticating, the user sends their message again.

### Network Failure

Connection dropped, DNS failure, timeout, etc.

```
  ─── Connection Error ───────────────────────────────────────────
  Could not reach api.anthropic.com. Check your network connection.
  Send another message to retry.
```

No auto-retry for network errors (unlike rate limits). The issue is likely persistent until the user's network recovers. The user sends another message when ready.

### Stream Interrupted

The model's response was cut off mid-stream (connection dropped during streaming).

```
─── Cortex ───────────────────────────────────────────────────────
I'll refactor the auth module. The key changes are:

1. Convert all callback-based functions to async/aw

  [response interrupted]
```

Whatever was received is displayed. `[response interrupted]` appended in muted text. The user can send another message to continue (e.g., "continue" or re-ask the question). The partial response stays in conversation history so the model has context.

### Compaction Event

Not an error, but an informational inline notification when Cortex automatically compacts context:

```
  ─── Context Compacted ──────────────────────────────────────────
  Reduced from 148k to 62k tokens (microcompaction + summarization)
```

Brief, muted text. Not interactive. The footer token count updates to reflect the new usage.

### Budget Exhaustion

Cortex's budget guards can set token or cost limits. In practice, compaction should prevent hitting the context window ceiling. But if the budget is artificially constrained (via `/context-window` or a hard cost cap) and compaction cannot free enough space, the session reaches its limit.

```
  ─── Context Limit Reached ──────────────────────────────────────
  Context window is full (200k/200k tokens).
  Compaction has already run. Options:

  ▸ Increase context window (/context-window)
    Start a new session (/clear)
```

This should be rare. The primary path is to increase the context window limit if it was artificially constrained, or start fresh. If the model's actual context window is full and compaction has exhausted all three layers, the only option is a new session.

### MCP Server Disconnected

Cortex auto-reconnects MCP servers (3 retries). If reconnection fails:

```
  ─── MCP Server Disconnected ────────────────────────────────────
  Server "postgres-tools" is unavailable. Its tools are disabled.
  Reconnect with /login or restart the session.
```

Muted warning. The session continues without those tools. The agent is informed via its context (the tools simply disappear from its available tool list).

## Keyboard Shortcuts

| Key | Context | Action |
|-----|---------|--------|
| Enter | Editor | Submit message |
| Shift+Enter | Editor | New line |
| Escape | Editor | Cancel input / close overlay |
| Escape | Overlay | Close overlay |
| Click outside | Fullscreen | Dismiss the frontmost menu or viewer |
| Up/Down | Overlay | Navigate options |
| Enter | Overlay | Select option |
| Up | Empty editor | Recall previous message |
| Ctrl+C | Anywhere | Interrupt current operation |
| Ctrl+E | Editor | Expand or collapse the latest work block (fullscreen: click it, then click a call for its output) |
| Ctrl+Shift+E | Editor | Expand or collapse every work block |
| Ctrl+G | Editor | Browse running subagents (Up/Down to select, Enter to open, Esc to close) |
| PageUp/PageDown | Fullscreen | Scroll the transcript one page |
| Ctrl+Home/Ctrl+End | Fullscreen | Jump to the top or the latest output |
| Ctrl+Up/Ctrl+Down | Fullscreen | Jump to the previous or next prompt |
| Ctrl+Shift+F | Fullscreen | Search the transcript (Enter/Shift+Enter between matches, Esc closes) |
| Mouse wheel / drag | Fullscreen | Scroll; drag selects and copies text |

## Theming

Cortex Code uses a JSON theme system (implemented at the application level, not in pi-tui). The theme defines ~20 named color slots:

```json
{
  "name": "default",
  "colors": {
    "primary": "#00E5CC",
    "primaryMuted": "#008577",
    "accent": "#FFB347",
    "error": "#FF6B6B",
    "success": "#4ADE80",
    "muted": "#6B7280",
    "border": "#008577",
    "badgeBg": "#00E5CC",
    "badgeText": "#000000",
    "userLabel": "#00E5CC",
    "assistantLabel": "#00E5CC",
    "toolName": "#FFFFFF",
    "toolArgs": "#6B7280",
    "toolSuccess": "#4ADE80",
    "toolError": "#FF6B6B",
    "tokenNormal": "#4ADE80",
    "tokenWarning": "#FFB347",
    "tokenCritical": "#FF6B6B",
    "spinnerColor": "#00E5CC",
    "codeBackground": "#1a1a2e"
  }
}
```

Themes are loadable from `~/.cortex/themes/` and selectable via a future `/theme` command. V1 ships with the default teal theme only.

## First-Run Setup Flow

When the user launches Cortex Code with no credentials configured, the setup flow begins automatically. The goal is to get the user connected to at least one provider as quickly as possible.

### Step 1: Welcome

```
┌──────────────────────────────────────────────────────────────────┐
│                                                                  │
│   ██████╗ ██████╗ ██████╗ ████████╗███████╗██╗  ██╗             │
│  ██╔════╝██╔═══██╗██╔══██╗╚══██╔══╝██╔════╝╚██╗██╔╝            │
│  ██║     ██║   ██║██████╔╝   ██║   █████╗   ╚███╔╝             │
│  ██║     ██║   ██║██╔══██╗   ██║   ██╔══╝   ██╔██╗             │
│  ╚██████╗╚██████╔╝██║  ██║   ██║   ███████╗██╔╝ ██╗            │
│   ╚═════╝ ╚═════╝ ╚═╝  ╚═╝   ╚═╝   ╚══════╝╚═╝  ╚═╝            │
│                                                    code          │
│                                                                  │
│  Welcome! Let's connect to a provider to get started.            │
│                                                                  │
│  How would you like to connect?                                  │
│                                                                  │
│  ▸ Sign in with OAuth          (quickest)                        │
│    Enter an API key                                              │
│    Connect to Ollama           (local, detected ✓)               │
│    Custom connection                                             │
│                                                                  │
└──────────────────────────────────────────────────────────────────┘
```

Three tiers of connection, ordered by ease of use. If Ollama is detected running locally (checked via `GET http://localhost:11434/` with a 2-second timeout on startup), it gets a green checkmark badge and appears prominently.

**Navigation**: Escape goes back one level at any point in the setup flow. From the provider selection screen, Escape returns to the tier selection. From the tier selection, Escape is a no-op (credentials are required to proceed).

### Step 2a: OAuth Provider Selection

If the user picks "Sign in with OAuth":

```
  Select a provider:

  ▸ Anthropic             (Claude models)
    OpenAI Codex          (GPT models)
    Google Gemini         (Gemini models)
    GitHub Copilot        (device flow)
```

Selecting a provider triggers the OAuth flow. pi-ai handles the OAuth callback server and browser redirect. On success:

```
  ✓ Signed in to Anthropic

  Select a primary model:

  ▸ claude-sonnet-4-6     (balanced)
    claude-opus-4-6       (most capable)
    claude-haiku-4-5      (fastest)

  Utility model: claude-haiku-4-5 (auto)
```

### Step 2b: API Key Entry

If the user picks "Enter an API key":

```
  Select a provider:

  ▸ Anthropic              ANTHROPIC_API_KEY
    OpenAI                 OPENAI_API_KEY
    Google                 GEMINI_API_KEY
    xAI (Grok)             XAI_API_KEY
    Groq                   GROQ_API_KEY
    Cerebras               CEREBRAS_API_KEY
    OpenRouter             OPENROUTER_API_KEY
    Mistral                MISTRAL_API_KEY
    Hugging Face           HF_TOKEN
    Other...
```

Provider list shows all API key providers from pi-ai. After selection, the user enters their key directly. The key is stored in `~/.cortex/credentials.json`. Cortex Code does not read API keys from environment variables; all credentials are managed through the credential store to avoid accidentally using keys intended for other tools.

```
  Anthropic API Key:
  > sk-ant-••••••••••••_

  Validating... ✓ Connected

  Select a primary model:
  ▸ claude-sonnet-4-6
    claude-opus-4-6
    claude-haiku-4-5

  Utility model: claude-haiku-4-5 (auto)
```

The API key input masks characters after entry (shows dots). A validation request confirms the key works before proceeding.

### Step 2c: Ollama Connection

If the user picks "Connect to Ollama" (only shown when detected):

```
  ✓ Connected to Ollama at localhost:11434

  Available models:

  ▸ qwen2.5-coder:32b     32B params, Q4_0
    deepseek-coder-v2:16b  16B params, Q4_K_M
    llama3:8b              8B params, Q4_0
    codellama:13b          13B params, Q4_0
```

Ollama detection:
1. On setup start, check `OLLAMA_HOST` env var, fall back to `http://localhost:11434`
2. `GET /` with 2-second timeout to confirm Ollama is running
3. `GET /api/tags` to list available models
4. Connect via pi-ai's OpenAI-compatible API using base URL `http://localhost:11434/v1`

If Ollama is not detected but the user still picks it, show instructions:

```
  Ollama not detected at localhost:11434

  To install Ollama: https://ollama.ai/download
  To start Ollama: ollama serve

  Press any key to retry, or Escape to go back.
```

### Step 2d: Custom Connection

For advanced users connecting to custom OpenAI-compatible endpoints:

```
  Base URL:
  > http://my-server:8080/v1_

  API Key (optional):
  > _

  Connection name:
  > my-server_

  Testing connection... ✓ Connected

  Available models:
  ▸ my-custom-model
```

### Step 3: Setup Complete

```
  ─────────────────────────────────────────────────────────────────
  ✓ Setup complete!

  Provider: Anthropic (OAuth)
  Primary model: claude-sonnet-4-6
  Utility model: claude-haiku-4-5 (auto)

  You can add more providers later with /login
  You can switch models with /model

  Ready for new conversation
  ─────────────────────────────────────────────────────────────────
  > _
```

Credentials are saved to `~/.cortex/credentials.json`. The session transitions directly into the normal chat interface.

### `/login` Flow (Re-authentication and Adding Providers)

`/login` opens an overlay with two paths: re-authenticate an existing provider, or add a new one.

```
  ┌─────────────────────────────────────────────────┐
  │  Login                                          │
  │                                                 │
  │  Connected providers:                           │
  │    Anthropic (OAuth) ── signed in               │
  │    Ollama ── connected                          │
  │                                                 │
  │  ▸ Re-authenticate a provider                   │
  │    Add a new provider                           │
  │                                                 │
  └─────────────────────────────────────────────────┘
```

**Re-authenticate** shows connected providers. Selecting one runs the appropriate flow:

- **OAuth providers**: triggers the OAuth flow again (browser opens, callback server starts). On success, replaces the stored credentials. The user sees: `✓ Re-authenticated with Anthropic`
- **API key providers**: prompts for a new API key. Validates, then replaces the stored key. The user sees the masked input and validation spinner.
- **Ollama**: re-checks the Ollama endpoint. If Ollama has moved to a different host, prompts for the new URL.
- **Custom connections**: prompts for updated base URL and/or API key.

**Add a new provider** runs the same tier selection as the first-run setup (OAuth / API key / Ollama / Custom), rendered as an overlay rather than a full-screen flow.

### `/logout` Flow

`/logout` shows connected providers and lets the user remove one:

```
  ┌─────────────────────────────────────────────────┐
  │  Logout                                         │
  │                                                 │
  │  Remove credentials for:                        │
  │                                                 │
  │  ▸ Anthropic (OAuth)                            │
  │    Ollama                                       │
  │                                                 │
  └─────────────────────────────────────────────────┘
```

Selecting a provider removes its credentials from `~/.cortex/credentials.json` (and from macOS Keychain if stored there). If the removed provider was the active one, prompts the user to switch models via `/model`.

## Model Switch Warning

When `/model` selects a model whose context window is smaller than current token usage, an inline confirmation appears before switching:

```
  ─── Warning ────────────────────────────────────────────────────
  Switching to claude-haiku-4-5 (context: 200k → 200k).
  Current usage: 142k tokens exceeds the new model's window.

  ▸ Run /compact first, then switch
    Switch anyway (compaction will trigger automatically)
    Cancel
```

Arrow-key navigation, Enter to confirm. If the user picks "Run /compact first," compaction runs and the model switch happens automatically after. The warning only appears when current usage exceeds the new model's context window; switching between same-size models proceeds immediately.

## Design Constraints (pi-tui)

These constraints shape the design:

- **Line-based components**: a component renders lines for a given width. `VStack`/`HStack` allocate regions (basis, grow, shrink, min/max size) on the fullscreen screen; within a component, horizontal composition is manual string padding with `visibleWidth()`, `truncateToWidth()`, and `sliceByColumn()`.
- **Pinning and scrolling are fullscreen-only**: `ScrollView` and fixed regions need `TuiAltScreen`. On the inline screen the terminal owns scrollback, so the dock is simply the last rows.
- **Mouse is fullscreen-only**: components can implement `handleMouse` (click to expand, wheel in viewers), and it is never called inline. Every mouse action has a keyboard equivalent.
- **Overlays are the layering mechanism**: dialogs and pickers float above content as overlays. A display-mode switch is refused while one is open, because an overlay cannot move to the new screen.
- **No built-in progress bars or tables**: custom components needed if we want these.
- **Spinner is braille-only**: the Loader component provides the standard braille spinner at 80ms. The retry countdown updates in place once per second.
- **Resize handling**: pi-tui handles terminal resize automatically. Width changes trigger a full repaint; height changes trigger a viewport update. No consumer-side `SIGWINCH` handling needed.
