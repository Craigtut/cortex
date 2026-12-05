/**
 * Copy text to the system clipboard.
 *
 * Fullscreen mode owns text selection, so the terminal's own copy no longer
 * applies and Cortex Code has to put the selection on the clipboard itself.
 * OSC 52 alone is not enough: macOS Terminal.app and tmux without clipboard
 * passthrough accept the sequence and drop it, so a "Copied!" would be a lie.
 * The order is pi-tui's native helper, then the platform's clipboard command,
 * then OSC 52 as the last resort. A remote session (SSH, mosh) also gets OSC 52
 * because the clipboard the user wants is the client's, not the server's.
 */

import { spawn } from 'node:child_process';
import { getNativeClipboard } from '@earendil-works/pi-tui';

/** Terminals cap OSC 52 payloads; past this, the write is dropped silently. */
const MAX_OSC52_ENCODED_LENGTH = 100_000;
const COMMAND_TIMEOUT_MS = 5_000;

export interface ClipboardDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Writes raw bytes to the terminal (for OSC 52). */
  writeTerminal: (data: string) => void;
  nativeSetText?: ((text: string) => Promise<void>) | undefined;
  runCommand: (command: string, args: string[], input: string) => Promise<boolean>;
}

/** True when copied, or a short reason to show the user when nothing could copy. */
export async function copyToClipboard(
  text: string,
  writeTerminal: (data: string) => void,
): Promise<true | string> {
  return copyWith(text, {
    platform: process.platform,
    env: process.env,
    writeTerminal,
    nativeSetText: nativeSetText(),
    runCommand,
  });
}

export async function copyWith(text: string, deps: ClipboardDeps): Promise<true | string> {
  let copied = false;

  // pi-tui's native helper covers macOS and Windows. On Linux it leaves
  // ownership to the command-line tools, which keep serving the selection.
  if (deps.platform !== 'linux' && deps.nativeSetText) {
    try {
      await deps.nativeSetText(text);
      copied = true;
    } catch {
      // Fall through to the platform command.
    }
  }

  if (!copied) {
    for (const [command, args] of platformCommands(deps.platform, deps.env)) {
      if (await deps.runCommand(command, args, text)) {
        copied = true;
        break;
      }
    }
  }

  const remote = Boolean(deps.env['SSH_CONNECTION'] || deps.env['SSH_CLIENT'] || deps.env['MOSH_CONNECTION']);
  if (remote || !copied) {
    const encoded = Buffer.from(text).toString('base64');
    if (encoded.length <= MAX_OSC52_ENCODED_LENGTH) {
      deps.writeTerminal(`\x1b]52;c;${encoded}\x07`);
      copied = true;
    } else if (!copied) {
      return 'Selection too large to copy';
    }
  }

  return copied ? true : 'Copy failed';
}

function platformCommands(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): [string, string[]][] {
  if (platform === 'darwin') return [['pbcopy', []]];
  if (platform === 'win32') return [['clip', []]];
  const commands: [string, string[]][] = [];
  if (env['WAYLAND_DISPLAY']) commands.push(['wl-copy', ['-t', 'text/plain']]);
  if (env['DISPLAY']) {
    commands.push(['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]);
  }
  return commands;
}

function nativeSetText(): ((text: string) => Promise<void>) | undefined {
  try {
    const clipboard = getNativeClipboard();
    return clipboard?.setText ? (text) => clipboard.setText!(text) : undefined;
  } catch {
    return undefined;
  }
}

/** Run a clipboard command with the text on stdin. Resolves false on any failure. */
function runCommand(command: string, args: string[], input: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      done(false);
    }, COMMAND_TIMEOUT_MS);
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
    child.stdin?.on('error', () => done(false));
    child.stdin?.end(input);
  });
}
