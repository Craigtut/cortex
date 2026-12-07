/**
 * The two ways `cortex exec` reports a run (docs/cortex-code/exec-mode.md):
 *
 * - JSON: one object per line on stdout, the Cortex session stream wrapped
 *   in `exec.started` and `exec.completed`, with an `exec.classifier` line
 *   for each action classifier outcome.
 * - Plain: the final reply on stdout, progress for a person on stderr.
 */

import type {
  SandboxRung,
  SandboxStatus,
  SessionLogEntry,
  SessionStreamEvent,
  SettledUsage,
} from '@animus-labs/cortex';
import type { JudgedAction } from '../permissions/action-judge.js';
import type { PermissionMode } from '../permissions/mode.js';

/** `blocked`: stopped because the action classifier hit its block limit. */
export type ExecStatus = 'completed' | 'failed' | 'aborted' | 'blocked';

export interface ExecStartedInfo {
  cliVersion: string;
  cwd: string;
  sessionId: string;
  resumed: boolean;
  /** The permission mode the run used. Asks are refused in every mode: no one is there. */
  permissions: PermissionMode;
  sandbox: { rung: SandboxRung; status: SandboxStatus | null };
  maxCostUsd: number | null;
}

export interface ExecCompletedInfo {
  status: ExecStatus;
  exitCode: number;
  finalReply: string | null;
  durationMs: number;
  /** The run's spend, from its `settled` event; null if it never settled. */
  usage: SettledUsage | null;
  error?: { category: string; message: string };
}

export interface ExecStartedEvent extends ExecStartedInfo {
  v: 1;
  type: 'exec.started';
  ts: number;
}

export interface ExecCompletedEvent extends ExecCompletedInfo {
  v: 1;
  type: 'exec.completed';
  ts: number;
}

/** One action classifier outcome, so a reader can tell a classifier block from an agent failure. */
export interface ExecClassifierEvent extends JudgedAction {
  v: 1;
  type: 'exec.classifier';
  ts: number;
}


/** What a sink writes to. Matches process.stdout and process.stderr. */
export interface OutputStream {
  write(chunk: string): boolean;
  isTTY?: boolean;
  once?(event: 'drain', listener: () => void): unknown;
  writableNeedDrain?: boolean;
}

export interface ExecSink {
  started(info: ExecStartedInfo): void;
  event(event: SessionStreamEvent): void;
  classified(outcome: JudgedAction): void;
  completed(info: ExecCompletedInfo): void;
  /** A diagnostic for a person, never for stdout's reader. */
  notice(message: string): void;
  /** Resolves once everything written has been handed off. */
  flush(): Promise<void>;
}

export interface SinkStreams {
  stdout: OutputStream;
  stderr: OutputStream;
}

function drained(stream: OutputStream): Promise<void> {
  if (!stream.writableNeedDrain || !stream.once) return Promise.resolve();
  return new Promise((resolve) => { stream.once!('drain', resolve); });
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

export function createJsonSink({ stdout, stderr }: SinkStreams): ExecSink {
  const line = (value: object): void => { stdout.write(`${JSON.stringify(value)}\n`); };
  return {
    started: (info) => line({ v: 1, type: 'exec.started', ts: Date.now(), ...info } satisfies ExecStartedEvent),
    event: (event) => line(event),
    classified: (outcome) => line({ v: 1, type: 'exec.classifier', ts: Date.now(), ...outcome } satisfies ExecClassifierEvent),
    completed: (info) => line({ v: 1, type: 'exec.completed', ts: Date.now(), ...info } satisfies ExecCompletedEvent),
    notice: (message) => { stderr.write(`${message}\n`); },
    flush: async () => { await Promise.all([drained(stdout), drained(stderr)]); },
  };
}

// ---------------------------------------------------------------------------
// Plain
// ---------------------------------------------------------------------------

/** Argument keys worth showing on a tool line, most telling first. */
const PREVIEW_KEYS = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'instructions'];

function oneLine(text: string, max = 100): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function argPreview(args: Record<string, unknown>): string {
  for (const key of PREVIEW_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value.length > 0) return oneLine(value);
  }
  const first = Object.values(args).find((value) => typeof value === 'string' && value.length > 0);
  return typeof first === 'string' ? oneLine(first) : '';
}

function money(usd: number): string {
  return usd < 0.01 && usd > 0 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function errorLine(entry: SessionLogEntry): string {
  const category = typeof entry.data?.['category'] === 'string' ? ` (${entry.data['category']})` : '';
  return `error${category}: ${oneLine(entry.content, 300)}`;
}

/**
 * Progress on stderr, the answer on stdout. Replies are shown as they
 * arrive, so a person watching sees a duplex acknowledgment at once; the
 * final one goes to stdout at the end. When both streams are the same
 * terminal the final reply is already on screen, so it is not repeated.
 */
export function createPlainSink({ stdout, stderr }: SinkStreams): ExecSink {
  const progress = (text: string): void => { stderr.write(`${text}\n`); };
  let lastReplyShown: string | null = null;

  return {
    started: () => {},
    event: (event) => {
      switch (event.type) {
        case 'log.entry': {
          const { entry } = event;
          if (entry.type === 'reply') {
            progress(`\n${entry.content.trim()}\n`);
            lastReplyShown = entry.content;
          } else if (entry.type === 'error') {
            progress(errorLine(entry));
          } else if (entry.type === 'directive') {
            progress(`delegated: ${oneLine(entry.content)}`);
          } else if (entry.type === 'lifecycle' && entry.data?.['event'] === 'budget_breached') {
            progress('cost limit reached, stopping');
          }
          break;
        }
        case 'tool.call_start': {
          const preview = argPreview(event.args);
          progress(`> ${event.toolName}${preview ? ` ${preview}` : ''}`);
          break;
        }
        case 'tool.call_end':
          if (event.isError) progress(`  ${event.toolName} failed: ${oneLine(event.error ?? event.output, 200)}`);
          break;
        case 'memory.swap':
          progress(`memory: ${event.removedCount} messages moved into observations`);
          break;
        case 'memory.error':
          if (event.info.consecutiveFailures === 1) progress(`memory model failing: ${oneLine(event.info.error.message, 200)}`);
          break;
        case 'memory.recovered':
          progress('memory model recovered');
          break;
        case 'memory.gap':
          progress(`memory gap: ${event.info.droppedMessages} messages left context unrecorded (${event.info.reason})`);
          break;
        default:
          break;
      }
    },
    // An allow is the expected case; only what stopped or could not be judged is shown.
    classified: (outcome) => {
      if (outcome.verdict === 'block') progress(`  classifier blocked ${outcome.tool}: ${oneLine(outcome.detail ?? '', 200)}`);
      if (outcome.verdict === 'none') progress(`  classifier gave no verdict on ${outcome.tool}: ${oneLine(outcome.detail ?? '', 200)}`);
    },
    completed: (info) => {
      if (info.finalReply !== null) {
        const alreadyOnScreen = stdout.isTTY === true && stderr.isTTY === true && lastReplyShown === info.finalReply;
        if (!alreadyOnScreen) stdout.write(`${info.finalReply.trim()}\n`);
      }
      const parts = [`${info.status} in ${seconds(info.durationMs)}`];
      if (info.usage) {
        parts.push(`${info.usage.total.turns} ${info.usage.total.turns === 1 ? 'turn' : 'turns'}`);
        parts.push(money(info.usage.total.costUsd));
      }
      progress(parts.join(', '));
      if (info.error) progress(`${info.error.category}: ${info.error.message}`);
    },
    notice: (message) => progress(message),
    flush: async () => { await Promise.all([drained(stdout), drained(stderr)]); },
  };
}
