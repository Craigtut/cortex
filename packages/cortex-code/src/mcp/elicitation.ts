/**
 * The session's answer to MCP elicitation: a server asking the user for
 * input (a form, or a URL to open) in the middle of a tool call.
 *
 * With a TUI, the request waits its turn behind any tool or network prompt
 * (one shared prompt lock), then shows inline. A URL is opened only after
 * the user chose to open it. With no one to ask (`cortex exec`), the request
 * is declined and reported, never dropped silently.
 */

import type {
  McpElicitationHandler,
  McpElicitationRequest,
  McpElicitationResult,
} from '@animus-labs/cortex';
import { log } from '../logger.js';
import type { PromptLock } from '../permissions/prompt-lock.js';
import { openExternalUrl } from '../terminal/open-url.js';
import type { App } from '../tui/app.js';
import type { TranscriptManager } from '../tui/transcript.js';
import { fieldsFromSchema } from './elicitation-form.js';

export interface ElicitationApp {
  showElicitationPrompt: App['showElicitationPrompt'];
  transcript: Pick<TranscriptManager, 'addNotification'>;
}

export interface ElicitationHandlerDeps {
  getApp: () => ElicitationApp | null;
  /** The lock tool and network prompts take, so asks never overlap on screen. */
  promptLock: PromptLock;
  /** Opens a URL in the browser. Defaults to the platform opener (no shell). */
  openUrl?: (url: string) => Promise<void>;
  /** Told about every request declined because no one can answer. */
  onUnattended?: (request: McpElicitationRequest) => void;
}

/** Build the handler Cortex calls for every elicitation request. */
export function createElicitationHandler(deps: ElicitationHandlerDeps): McpElicitationHandler {
  const openUrl = deps.openUrl ?? openExternalUrl;

  return async (request) => {
    const app = deps.getApp();
    if (!app) {
      log.warn('Declined an MCP elicitation request: no one is available to answer it', {
        serverName: request.serverName,
        mode: request.mode,
      });
      deps.onUnattended?.(request);
      return { action: 'decline' };
    }
    if (request.signal.aborted) return { action: 'cancel' };

    const refusal = unanswerable(request);
    if (refusal) {
      log.warn('Declined an MCP elicitation request', { serverName: request.serverName, reason: refusal });
      app.transcript.addNotification('MCP Request Declined', `"${request.serverName}" asked for input: ${refusal}`);
      return { action: 'decline' };
    }

    const release = await acquireUnlessAborted(deps.promptLock, request.signal);
    if (!release) return { action: 'cancel' };
    let result: McpElicitationResult;
    try {
      if (request.signal.aborted) return { action: 'cancel' };
      result = await app.showElicitationPrompt(request);
    } finally {
      release();
    }

    log.info('MCP elicitation answered', { serverName: request.serverName, mode: request.mode, action: result.action });
    if (request.signal.aborted) {
      app.transcript.addNotification('MCP', `"${request.serverName}" withdrew its request.`);
      return { action: 'cancel' };
    }
    if (request.mode === 'url' && result.action === 'accept') {
      try {
        await openUrl(request.url);
      } catch (err) {
        app.transcript.addNotification(
          'MCP',
          `Could not open the browser (${err instanceof Error ? err.message : String(err)}). Open this URL yourself:\n${request.url}`,
        );
      }
    }
    return result;
  };
}

/** Why a request cannot be shown at all, or null when it can. */
function unanswerable(request: McpElicitationRequest): string | null {
  if (request.mode === 'url') {
    let protocol: string;
    try {
      protocol = new URL(request.url).protocol;
    } catch {
      return 'the URL is not valid.';
    }
    return protocol === 'https:' || protocol === 'http:' ? null : 'only http and https URLs can be opened.';
  }
  const { unsupported } = fieldsFromSchema(request.requestedSchema);
  const required = new Set(request.requestedSchema.required ?? []);
  const missing = unsupported.filter(name => required.has(name));
  if (missing.length > 0) return `the form has required fields of an unsupported type (${missing.join(', ')}).`;
  if (unsupported.length > 0) {
    log.info('Skipping unsupported optional elicitation fields', { serverName: request.serverName, fields: unsupported });
  }
  return null;
}

/**
 * Take the prompt lock in turn, or give up if the request is withdrawn
 * while it waits. A lock granted after giving up is released at once.
 */
function acquireUnlessAborted(lock: PromptLock, signal: AbortSignal): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    let gaveUp = false;
    const onAbort = (): void => {
      gaveUp = true;
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void lock.acquire().then((release) => {
      signal.removeEventListener('abort', onAbort);
      if (gaveUp) release();
      else resolve(release);
    });
  });
}
