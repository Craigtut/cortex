import { Container, Text, Markdown, Spacer } from '@earendil-works/pi-tui';
import type { TUI } from '@earendil-works/pi-tui';
import { stripWorkingTags } from '@animus-labs/cortex';
import type { ErrorCategory } from '@animus-labs/cortex';
import { colors, markdownTheme } from './theme.js';
import { addSplitFlapBoard } from './split-flap.js';
import { WorkBlock } from './renderers/work-block.js';
import { Notice, type NoticeContent, type NoticeSeverity } from './notice.js';
import { NO_HOVER, type HoverTracker } from './pointer-hover.js';
// Import renderers to trigger their self-registration with the registry
import './renderers/read-renderer.js';
import './renderers/edit-renderer.js';
import './renderers/write-renderer.js';
import './renderers/bash-renderer.js';
import './renderers/grep-renderer.js';
import './renderers/glob-renderer.js';
import './renderers/web-fetch-renderer.js';
import './renderers/sub-agent-renderer.js';
import './renderers/task-output-renderer.js';
import type { FreezeDiagnostics } from '../diagnostics/freeze.js';

/**
 * Manages the chatContainer: adds child components for each message,
 * tool call, notification, and permission prompt.
 *
 * Follows the Mastra Code pattern: when a tool call starts mid-message,
 * the current assistant message is frozen and a new one starts after
 * the tool component.
 */

type TranscriptItemCategory = 'activity' | 'routine-notification' | 'other' | 'spacer' | null;

interface ExpandableTranscriptItem {
  readonly isExpanded: boolean;
  toggleExpand(): void;
  dispose(): void;
}

/** Visual severity of a notification; see {@link Notice}. */
export type NotificationSeverity = NoticeSeverity;

/** The retry countdown, the attempt in flight, or the failure it ended with. */
export type RetryStatusView =
  | {
      phase: 'waiting';
      attempt: number;
      maxAttempts: number;
      category: ErrorCategory;
      secondsRemaining: number;
      providerWait: boolean;
      detail?: string;
    }
  | { phase: 'reconnecting'; attempt: number; maxAttempts: number }
  | { phase: 'failed'; attempt: number; category: ErrorCategory; secondsRemaining?: number; detail?: string };

const RETRY_REASONS: Partial<Record<ErrorCategory, string>> = {
  network: 'Network error',
  server_error: 'Provider error',
  rate_limit: 'Rate limited',
};

/** Format a countdown in hours, minutes, and seconds. */
function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.ceil(totalSeconds));
  if (s < 60) return `${s}s`;
  const minutes = Math.floor(s / 60);
  const seconds = s % 60;
  if (minutes >= 60) {
    return `${Math.floor(minutes / 60)}h ${(minutes % 60).toString().padStart(2, '0')}m`;
  }
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export class TranscriptManager {
  /** The current streaming assistant message Markdown component. */
  private currentAssistantMarkdown: Markdown | null = null;
  private streamingAssistantLayout: { spacer: Spacer | undefined; previousCategory: TranscriptItemCategory } | null = null;
  /** Accumulated raw text for the current visible assistant segment. */
  private currentAssistantText = '';
  /** Accumulated raw text streamed during the current assistant turn. */
  private assistantTurnText = '';
  /** Raw offset where the current visible assistant segment started. */
  private currentAssistantSegmentStart = 0;
  /** The work block each tool call landed in, by tool call ID. */
  private toolCalls = new Map<string, WorkBlock>();
  /** Every work block in the transcript, oldest first. */
  private workBlocks: WorkBlock[] = [];
  /** The block tool calls are joining now; prose or the turn's end closes it. */
  private activeBlock: WorkBlock | null = null;
  private lastExpandable: ExpandableTranscriptItem | null = null;
  /** Runs a slash command, as if typed: a notice's action ("run /login") is clickable. */
  onRunCommand: ((command: string) => void) | null = null;
  private hover: HoverTracker = NO_HOVER;
  /** Track running sub-agent IDs for the activity indicator. */
  private runningSubAgents = new Set<string>();
  private activityIndicator: Text | null = null;
  /** Compact, in-place line for background retry status (countdown/attempts). */
  private retryStatusLine: Text | null = null;
  /** Tracks the category of the last item added to chatContainer for spacing decisions. */
  private lastAddedItemCategory: TranscriptItemCategory = null;
  /** Throttle renders to avoid overwhelming the terminal during rapid events. */
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRenderTime = 0;
  private static readonly MIN_RENDER_INTERVAL_MS = 100;

  constructor(
    private chatContainer: Container,
    private tui: TUI,
    private activityContainer?: Container,
    private diagnostics?: FreezeDiagnostics,
  ) {}

  /** The hover fullscreen's clickable rows share (work blocks, notices with a command). */
  setHoverTracker(hover: HoverTracker): void {
    this.hover = hover;
  }

  /**
   * Request a TUI render, throttled to avoid flooding the terminal with output
   * during rapid event bursts (tool calls, streaming chunks).
   */
  private throttledRender(): void {
    const now = Date.now();
    const elapsed = now - this.lastRenderTime;

    if (elapsed >= TranscriptManager.MIN_RENDER_INTERVAL_MS) {
      this.lastRenderTime = now;
      this.tui.requestRender();
    } else if (!this.renderTimer) {
      const delay = TranscriptManager.MIN_RENDER_INTERVAL_MS - elapsed;
      this.renderTimer = setTimeout(() => {
        this.renderTimer = null;
        this.lastRenderTime = Date.now();
        this.tui.requestRender();
      }, delay);
    }
  }

  /** Force an immediate render (for user-initiated actions like submit). */
  private immediateRender(): void {
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    this.lastRenderTime = Date.now();
    this.tui.requestRender();
  }

  /**
   * Add a spacer before a new item unless:
   * - Nothing has been added yet
   * - The previous item was already a spacer
   * - One activity row (tool line or group) follows another: the activity
   *   stream packs contiguously, with blank lines only around prose.
   */
  private maybeAddSpacer(nextIsActivity: boolean): Spacer | undefined {
    if (this.lastAddedItemCategory === null) return;
    if (this.lastAddedItemCategory === 'spacer') return;
    if (nextIsActivity && this.lastAddedItemCategory === 'activity') return;

    const spacer = new Spacer(1);
    this.chatContainer.addChild(spacer);
    // Don't set lastAddedItemCategory here; the caller sets it for the actual item.
    return spacer;
  }

  /** Add the startup banner to the transcript. */
  addBanner(
    version: string,
    project: string,
    branch: string,
    update?: { latestVersion: string; packageName: string },
    { animate = true }: { animate?: boolean } = {},
  ): void {
    this.diagnostics?.recordTranscriptMutation('banner');
    this.chatContainer.addChild(new Spacer(1));

    // The wordmark as a split-flap board. It settles on a fresh start; a
    // resumed session renders the settled logo with no animation.
    addSplitFlapBoard(this.chatContainer, this.tui, { animate });

    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(
      new Text(
        `  ${colors.primary('cortex code')}${colors.muted(' // coding agent')}`,
        0,
        0,
      ),
    );

    const meta = [`v${version}`, project, branch].filter(Boolean).join('  ·  ');
    this.chatContainer.addChild(new Text(colors.muted(`  ${meta}`), 0, 0));

    if (update) {
      this.chatContainer.addChild(
        new Text(colors.accent(`  → ${update.latestVersion} available`), 0, 0),
      );
      this.chatContainer.addChild(
        new Text(colors.muted(`    npm i -g ${update.packageName}@latest`), 0, 0),
      );
    }
    this.chatContainer.addChild(new Text(colors.muted('  /help for commands'), 0, 0));
    this.chatContainer.addChild(new Spacer(1));
    this.lastAddedItemCategory = 'spacer';
  }

  /** Add a user message to the transcript. */
  addUserMessage(text: string): void {
    this.finalizeCurrentAssistant();
    this.closeWorkBlock();
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new Text(text, 2, 1, colors.userMessageBg));
    this.chatContainer.addChild(new Spacer(1));
    this.lastAddedItemCategory = 'spacer';
    this.diagnostics?.recordTranscriptMutation('user_message');
  }

  /** Start a new assistant message (renders streaming content). */
  startAssistantMessage(): void {
    this.finalizeCurrentAssistant();
    this.currentAssistantText = '';
    this.currentAssistantMarkdown = null;
    this.assistantTurnText = '';
    this.currentAssistantSegmentStart = 0;
    this.diagnostics?.recordTranscriptMutation('assistant_start');
  }

  /** Append streaming text to the current assistant message. */
  appendAssistantChunk(chunk: string): void {
    this.assistantTurnText += chunk;
    this.currentAssistantText += chunk;
    // Strip working tags for display; raw text stays in currentAssistantText
    const displayText = stripWorkingTags(this.currentAssistantText);
    if (displayText.trim()) {
      this.closeWorkBlock();
    }
    if (!this.currentAssistantMarkdown) {
      if (!displayText.trim()) {
        this.diagnostics?.recordTranscriptMutation('assistant_chunk');
        this.throttledRender();
        return;
      }

      this.streamingAssistantLayout = {
        spacer: this.maybeAddSpacer(false), previousCategory: this.lastAddedItemCategory,
      };
      this.currentAssistantMarkdown = new Markdown(displayText, 0, 0, markdownTheme);
      this.chatContainer.addChild(this.currentAssistantMarkdown);
      this.lastAddedItemCategory = 'other';
    } else {
      this.currentAssistantMarkdown.setText(displayText);
    }
    this.diagnostics?.recordTranscriptMutation('assistant_chunk');
    this.throttledRender();
  }

  /** Finalize the current assistant message (e.g., strip working tags). */
  finalizeAssistantMessage(finalText?: string): void {
    const displayText = finalText !== undefined
      ? this.getFinalAssistantDisplayText(finalText)
      : undefined;
    if (finalText !== undefined) {
      this.currentAssistantText = this.currentAssistantMarkdown
        ? this.getFinalAssistantSegmentText(finalText)
        : displayText ?? '';
    }
    if (displayText?.trim()) {
      this.closeWorkBlock();
    }
    if (finalText !== undefined && displayText?.trim() && !this.currentAssistantMarkdown) {
      this.maybeAddSpacer(false);
      this.currentAssistantMarkdown = new Markdown(displayText, 0, 0, markdownTheme);
      this.chatContainer.addChild(this.currentAssistantMarkdown);
      this.lastAddedItemCategory = 'other';
    } else if (this.currentAssistantMarkdown && finalText !== undefined) {
      this.currentAssistantMarkdown.setText(displayText ?? finalText);
    }
    this.finalizeCurrentAssistant();
    this.diagnostics?.recordTranscriptMutation('assistant_final');
    this.immediateRender();
  }

  /** Drop the incomplete stream before replaying a failed model request. */
  discardAssistantMessage(): void {
    if (this.currentAssistantMarkdown) {
      const layout = this.streamingAssistantLayout;
      if (layout && this.chatContainer.children.at(-1) === this.currentAssistantMarkdown) {
        this.lastAddedItemCategory = layout.previousCategory;
      }
      this.chatContainer.removeChild(this.currentAssistantMarkdown);
      if (layout?.spacer) this.chatContainer.removeChild(layout.spacer);
    }
    this.currentAssistantMarkdown = null;
    this.streamingAssistantLayout = null;
    this.currentAssistantText = '';
    this.assistantTurnText = '';
    this.currentAssistantSegmentStart = 0;
    this.immediateRender();
  }

  /**
   * Start a tool call display with per-tool rendering.
   * Freezes the current assistant message and adds the tool execution inline.
   */
  startToolCall(toolCallId: string, toolName: string, args: Record<string, unknown>): void {
    // Freeze current assistant message (Mastra Code pattern)
    this.freezeCurrentAssistant();

    const block = this.getOrCreateWorkBlock();
    block.startToolCall(toolCallId, toolName, args);
    this.toolCalls.set(toolCallId, block);
    this.lastExpandable = block;
    this.diagnostics?.recordTranscriptMutation('tool_start');
    this.throttledRender();
  }

  /** Start a sub-agent call (foreground or background) inline in the chat. */
  startSubAgentCall(toolCallId: string, args: Record<string, unknown>): void {
    this.startToolCall(toolCallId, 'SubAgent', args);
    this.runningSubAgents.add(toolCallId);
    this.updateActivityIndicator();
  }

  /** Update a tool call with streaming partial result. */
  updateToolCall(toolCallId: string, partialResult: unknown): void {
    const block = this.toolCalls.get(toolCallId);
    if (block) {
      block.updateToolCall(toolCallId, partialResult);
      this.diagnostics?.recordTranscriptMutation('tool_update');
      this.throttledRender();
    }
  }

  /** Complete a tool call with its result. */
  completeToolCall(toolCallId: string, result: unknown, details: unknown, durationMs: number): void {
    this.toolCalls.get(toolCallId)?.completeToolCall(toolCallId, result, details, durationMs);
    this.currentAssistantText = '';
    this.currentAssistantMarkdown = null;
    this.diagnostics?.recordTranscriptMutation('tool_complete');
    this.throttledRender();
  }

  /** Complete a sub-agent call. */
  completeSubAgentCall(
    toolCallId: string,
    result: unknown,
    status: string,
    usage: unknown,
  ): void {
    const u = typeof usage === 'object' && usage !== null
      ? usage as Record<string, unknown>
      : {};
    const details = {
      background: false,
      turns: Number(u['turns'] ?? 0),
      durationMs: Number(u['durationMs'] ?? 0),
      cost: Number(u['cost'] ?? 0),
      status,
      toolCalls: u['toolCalls'],
    };
    const durationMs = Number(u['durationMs'] ?? 0);
    this.completeToolCall(toolCallId, result, details, durationMs);
    this.runningSubAgents.delete(toolCallId);
    this.updateActivityIndicator();
  }

  /** Fail a tool call with an error. */
  failToolCall(toolCallId: string, error: string, durationMs: number): void {
    this.toolCalls.get(toolCallId)?.failToolCall(toolCallId, error, durationMs);
    this.currentAssistantText = '';
    this.currentAssistantMarkdown = null;
    this.diagnostics?.recordTranscriptMutation('tool_failed');
    this.throttledRender();
  }

  /** Fail a sub-agent call. */
  failSubAgentCall(toolCallId: string, error: string): void {
    this.failToolCall(toolCallId, error, 0);
    this.runningSubAgents.delete(toolCallId);
    this.updateActivityIndicator();
  }

  /**
   * Add a system notification (error, compaction, MCP notice, etc.).
   *
   * A single-line message joins the title as detail ("⚠  Title · detail ·
   * action"), so a routine notice costs one row. Pass `action` for the
   * accented call to action (e.g. a "/login" suggestion). A multi-line message
   * becomes a body under the title, for content that is genuinely a block
   * (command lists, status reports). See {@link Notice}.
   */
  addNotification(
    title: string,
    message: string,
    options?: { severity?: NotificationSeverity; action?: string },
  ): void {
    this.closeWorkBlock();
    // Drop blank lines at the ends only: a body's first-line indent is part of its layout.
    const body = message.replace(/^(?:[ \t]*\n)+/, '').trimEnd();
    // A report's body (a sandbox status listing "Denied reads") says nothing
    // about how the notice went, so only a one-line message informs the guess.
    const severity = options?.severity ?? this.inferSeverity(title, body.includes('\n') ? '' : body);
    if (body.includes('\n')) {
      this.addNotice({ severity, title, body, action: options?.action }, 'other');
    } else {
      this.addNotice({ severity, title, detail: body.trim(), action: options?.action }, 'routine-notification');
    }
    this.diagnostics?.recordTranscriptMutation('notification');
    this.immediateRender();
  }

  /** Toggle expand/collapse for the most recent tool (Ctrl+E). */
  toggleExpand(): void {
    if (this.lastExpandable) {
      this.lastExpandable.toggleExpand();
      this.tui.requestRender();
    }
  }

  /** Toggle expand/collapse for all tool results (Ctrl+Shift+E). */
  toggleExpandAll(): void {
    // Detect majority state: if any are collapsed, expand all; otherwise collapse all
    let anyCollapsed = false;
    const components = this.workBlocks;
    for (const tc of components) {
      if (!tc.isExpanded) {
        anyCollapsed = true;
        break;
      }
    }
    const targetState = anyCollapsed; // expand if any collapsed, collapse if all expanded

    for (const tc of components) {
      if (tc.isExpanded !== targetState) {
        tc.toggleExpand();
      }
    }
    this.tui.requestRender();
  }

  /** Clear the transcript. */
  clear(): void {
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    for (const block of this.workBlocks) {
      block.dispose();
    }
    this.chatContainer.clear();
    this.currentAssistantMarkdown = null;
    this.streamingAssistantLayout = null;
    this.currentAssistantText = '';
    this.assistantTurnText = '';
    this.currentAssistantSegmentStart = 0;
    // A hovered row may be one of those just removed.
    this.hover.release();
    this.toolCalls.clear();
    this.workBlocks = [];
    this.activeBlock = null;
    this.lastExpandable = null;
    this.runningSubAgents.clear();
    this.lastAddedItemCategory = null;
    this.diagnostics?.recordTranscriptMutation('clear');
    this.updateActivityIndicator();
  }

  /**
   * Update the activity indicator in the activity container.
   * Shows a single compact line when sub-agents are running.
   */
  private updateActivityIndicator(): void {
    if (!this.activityContainer) return;

    const count = this.runningSubAgents.size;

    if (count === 0) {
      // No running sub-agents: remove indicator
      if (this.activityIndicator) {
        this.activityContainer.removeChild(this.activityIndicator);
        this.activityIndicator = null;
        this.diagnostics?.recordTranscriptMutation('activity_indicator_removed');
      }
      return;
    }

    // Build compact summary: "⋯ 2 subagents running"
    const label = count === 1 ? '1 subagent running' : `${count} subagents running`;
    const displayText = colors.muted(`\u22EF ${label}`);

    if (this.activityIndicator) {
      this.activityIndicator.setText(displayText);
    } else {
      this.activityIndicator = new Text(displayText, 0, 0);
      this.activityContainer.addChild(this.activityIndicator);
    }
    this.diagnostics?.recordTranscriptMutation('activity_indicator_updated');
  }

  /**
   * Render or update the compact, in-place background-retry status line.
   *
   * One muted line in the activity area that the session refreshes (countdown
   * ticks, attempt count) instead of stacking bordered error boxes. Replaces
   * the heavyweight notification for transient, auto-retried failures.
   */
  setRetryStatus(view: RetryStatusView): void {
    if (!this.activityContainer) return;
    const text = this.formatRetryStatus(view);
    if (this.retryStatusLine) {
      this.retryStatusLine.setText(text);
    } else {
      // A retry supersedes the "thinking" spinner; pack tight in the activity area.
      this.retryStatusLine = new Text(text, 0, 0);
      this.activityContainer.addChild(this.retryStatusLine);
    }
    this.diagnostics?.recordTranscriptMutation('retry_status');
    this.immediateRender();
  }

  /** Remove the retry status line (on success, abort, or a new turn). */
  clearRetryStatus(): void {
    if (this.retryStatusLine && this.activityContainer) {
      this.activityContainer.removeChild(this.retryStatusLine);
      this.retryStatusLine = null;
      this.diagnostics?.recordTranscriptMutation('retry_status_cleared');
      this.immediateRender();
    }
  }

  private formatRetryStatus(view: RetryStatusView): string {
    switch (view.phase) {
      case 'waiting': {
        const reason = RETRY_REASONS[view.category] ?? 'Request failed';
        const duration = formatDuration(view.secondsRemaining);
        const timing = view.providerWait ? `provider requested a wait · retry in ${duration}` : `retry in ${duration}`;
        return (
          colors.accent(`⟳ ${reason}`) +
          colors.muted(` · ${timing} (${view.attempt}/${view.maxAttempts})`) +
          (view.detail ? colors.muted(` · ${view.detail}`) : '')
        );
      }
      case 'reconnecting':
        return colors.accent('⟳ Retrying…') + colors.muted(` · ${view.attempt}/${view.maxAttempts}`);
      case 'failed': {
        const reason = RETRY_REASONS[view.category] ?? 'Request failed';
        const attempts = view.attempt > 0 ? ` · gave up after ${view.attempt} ${view.attempt === 1 ? 'retry' : 'retries'}` : '';
        const detail = view.detail ? ` · ${view.detail}` : '';
        const action = view.secondsRemaining !== undefined
          ? `try again in ${formatDuration(view.secondsRemaining)}`
          : 'send a message to retry';
        return colors.error(`✕ ${reason}`) + colors.muted(`${attempts}${detail} · ${action}`);
      }
    }
  }

  /** Freeze the current assistant message (stop updating it). */
  private freezeCurrentAssistant(): void {
    if (this.currentAssistantMarkdown) {
      this.currentAssistantMarkdown = null;
      this.streamingAssistantLayout = null;
      this.currentAssistantText = '';
      this.currentAssistantSegmentStart = this.assistantTurnText.length;
    }
  }

  private getFinalAssistantSegmentText(finalText: string): string {
    if (
      this.assistantTurnText &&
      finalText.startsWith(this.assistantTurnText) &&
      this.currentAssistantSegmentStart <= finalText.length
    ) {
      return finalText.slice(this.currentAssistantSegmentStart);
    }
    return finalText;
  }

  private getFinalAssistantDisplayText(finalText: string): string {
    const fullDisplayText = stripWorkingTags(finalText);

    if (this.currentAssistantMarkdown) {
      return stripWorkingTags(this.getFinalAssistantSegmentText(finalText));
    }

    if (!this.assistantTurnText) {
      return fullDisplayText;
    }

    const streamedDisplayText = stripWorkingTags(this.assistantTurnText);
    if (!streamedDisplayText) {
      return fullDisplayText;
    }

    if (fullDisplayText === streamedDisplayText) {
      return '';
    }

    if (fullDisplayText.startsWith(streamedDisplayText)) {
      return fullDisplayText.slice(streamedDisplayText.length).trimStart();
    }

    return fullDisplayText;
  }

  private getOrCreateWorkBlock(): WorkBlock {
    if (this.activeBlock) return this.activeBlock;
    this.maybeAddSpacer(true);
    const block = WorkBlock.forTui(this.tui, this.hover);
    this.chatContainer.addChild(block);
    this.workBlocks.push(block);
    this.activeBlock = block;
    this.lastAddedItemCategory = 'activity';
    return block;
  }

  /** End the current stretch of work: prose, a notification, or the turn's end follows. */
  closeWorkBlock(): void {
    this.activeBlock?.close();
    this.activeBlock = null;
  }

  /**
   * One blank line before a notice, except under another one-line notice:
   * a burst of them reads as a short stack, not a wall. A notice with a body
   * is a block, so whatever follows it gets a blank line too.
   */
  private addNotice(content: NoticeContent, category: 'routine-notification' | 'other'): void {
    const packs = category === 'routine-notification' && this.lastAddedItemCategory === 'routine-notification';
    if (!packs) this.maybeAddSpacer(false);
    this.chatContainer.addChild(new Notice(content, { onCommand: this.onRunCommand ?? undefined, hover: this.hover }));
    this.lastAddedItemCategory = category;
    if (category === 'routine-notification') this.diagnostics?.recordTranscriptMutation('notification_routine');
  }

  private inferSeverity(title: string, message: string): NotificationSeverity {
    const text = `${title} ${message}`.toLowerCase();
    if (/\berror\b|failed|failure|denied|expired|invalid|unable|not found/.test(text)) {
      return 'error';
    }
    if (/degraded|exhausted|\bwarning\b|rate limit|\blimit\b/.test(text)) {
      return 'warning';
    }
    return 'info';
  }

  /** Finalize and detach the current assistant message. */
  private finalizeCurrentAssistant(): void {
    if (this.currentAssistantMarkdown) {
      if (!this.currentAssistantText.trim()) {
        this.chatContainer.removeChild(this.currentAssistantMarkdown);
      } else {
        this.chatContainer.addChild(new Spacer(1));
        this.lastAddedItemCategory = 'spacer';
      }
      this.currentAssistantMarkdown = null;
      this.streamingAssistantLayout = null;
      this.currentAssistantText = '';
    }
  }
}
