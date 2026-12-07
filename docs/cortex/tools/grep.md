# Grep Tool

Search file contents using regex. Built on ripgrep for performance.

## Parameters

| Parameter | Type | Required | Description |
|-----------|------|:--------:|-------------|
| `pattern` | string | Yes | Regex pattern to search for |
| `path` | string | No | File or directory to search in. Default: current working directory. |
| `glob` | string | No | Glob pattern to filter files (e.g., `*.ts`, `**/*.{js,jsx}`). Maps to `rg --glob`. |
| `type` | string | No | File type filter (e.g., `js`, `py`, `rust`). Maps to `rg --type`. More efficient than glob for standard file types. |
| `output_mode` | string | No | `files_with_matches` (default), `content`, or `count` |
| `context` | number | No | Lines of context before/after each match. Only in `content` mode. |
| `-i` | boolean | No | Case insensitive search. Default: false. Note: follows ripgrep's flag naming convention where `-i: true` means case INsensitive. |
| `head_limit` | number | No | Limit number of results. Default: 250. Pass 0 for the maximum of 1,000. |
| `offset` | number | No | Skip first N results before applying head_limit. Enables pagination. |
| `multiline` | boolean | No | Enable multiline mode where `.` matches newlines. Default: false. |

## Returns

**`content`** (sent to the LLM): one text block with newline-separated results.

- `files_with_matches` (default): File paths containing matches. Most token-efficient.
- `content`: Matching lines with file paths, line numbers, and optional surrounding context.
- `count`: One `file:count` line per file.

All modes respect `offset` and `head_limit` for pagination. When there are no results to display, the text is `No matches found.`

**`details`** (for UI/logs): `totalFiles` and `totalMatches` (counts depend on the output mode), `durationMs`, `truncated`, and `usingFallback`.

## Implementation Notes

### Ripgrep Integration
- Cortex uses the platform binary provided by `@vscode/ripgrep` rather than looking for `rg` on `PATH`.
- Uses ripgrep regex syntax (similar to Rust regex). Literal braces need escaping as `\{` `\}`.
- If ripgrep is unavailable or fails, Grep can fall back to a slower Node.js regex search only when the sandbox is not enforcing filesystem containment.
- Respects `.gitignore` by default.

### Token Economy
- Default output mode is `files_with_matches` (paths only). This is deliberately the most token-efficient option. The model should switch to `content` mode only when it needs the actual matching lines.
- The `offset` + `head_limit` pattern enables pagination through large result sets without loading everything into context.
- Grep itself does not truncate output. Oversized results are handled by the agent's [tool result persistence interceptor](../tool-result-persistence.md), which bookends and (when configured) persists the full content to disk so the model can Read specific sections.

### Error Handling

| Condition | Behavior |
|-----------|----------|
| Invalid regex pattern or missing path | The Node.js fallback reports an invalid pattern or missing path in `content`. With filesystem containment, Grep uses only ripgrep and may return no matches. |
| Permission denied on files | With filesystem containment, return only the matches ripgrep could read. |
| Zero matches | Return `No matches found.` in `content`. Not an error. |
| Ripgrep binary not found | Use the Node.js fallback unless filesystem containment is enforced, in which case Grep reports an error. |

### System Prompt Guidance
The system prompt should instruct:
- "Use Grep to search file contents. Do not use `grep` or `rg` via Bash."
- "Default to `files_with_matches` mode. Only use `content` mode when you need to see the matching lines."
- "Use the `type` parameter for standard file types (more efficient than glob patterns)."
