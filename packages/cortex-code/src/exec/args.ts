/**
 * Flags for `cortex exec` (docs/cortex-code/exec-mode.md). Parsing only:
 * reading stdin and resolving paths belong to the run.
 */

import { THINKING_LEVEL_ORDER, type SandboxRung, type ThinkingLevel } from '@animus-labs/cortex';
import { PERMISSION_MODES, RETIRED_PERMISSION_FLAGS, parsePermissionMode, type PermissionMode } from '../permissions/mode.js';
import { isThinkingLevel } from '../providers/launch-model.js';

export interface ExecArgs {
  /** The prompt argument; undefined or '-' means read stdin. */
  prompt: string | undefined;
  json: boolean;
  /** Also write the final reply here. */
  output: string | undefined;
  model: string | undefined;
  provider: string | undefined;
  effort: ThinkingLevel | undefined;
  /** `--duplex` / `--no-duplex`, or undefined to leave it to config. */
  duplex: boolean | undefined;
  /** `--permission-mode`, or undefined to let the run decide from the sandbox (see execPermissionMode). */
  permissionMode: PermissionMode | undefined;
  /** The rung for this run only, never remembered. */
  sandbox: SandboxRung | undefined;
  noWebFetch: boolean;
  maxCostUsd: number | undefined;
  resume: string | undefined;
  continueLast: boolean;
  /** `-C` / `--cd`, unresolved. */
  cd: string | undefined;
  includeReasoning: boolean;
}

export type ExecArgsResult =
  | { kind: 'run'; args: ExecArgs }
  | { kind: 'help' }
  | { kind: 'error'; message: string };

const SANDBOX_RUNGS: readonly SandboxRung[] = ['restricted', 'workspace', 'trusted', 'off'];

/** Parse the arguments after `exec`. */
export function parseExecArgs(argv: readonly string[]): ExecArgsResult {
  const args: ExecArgs = {
    prompt: undefined,
    json: false,
    output: undefined,
    model: undefined,
    provider: undefined,
    effort: undefined,
    duplex: undefined,
    permissionMode: undefined,
    sandbox: undefined,
    noWebFetch: false,
    maxCostUsd: undefined,
    resume: undefined,
    continueLast: false,
    cd: undefined,
    includeReasoning: false,
  };
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = (): string | null => {
      const next = argv[i + 1];
      // A flag is not a value; '-' (stdin) and a negative number are.
      if (next === undefined || (next.startsWith('-') && next !== '-' && !/^-\d/.test(next))) return null;
      i += 1;
      return next;
    };
    const missing = (): ExecArgsResult => ({ kind: 'error', message: `${arg} needs a value` });
    /** Null when the mode was taken, else the error for two different modes. */
    const choosePermissionMode = (mode: PermissionMode): ExecArgsResult | null => {
      if (args.permissionMode !== undefined && args.permissionMode !== mode) {
        return { kind: 'error', message: `Conflicting permission modes: ${args.permissionMode} and ${mode}. Choose one.` };
      }
      args.permissionMode = mode;
      return null;
    };

    switch (arg) {
      case '--json':
        args.json = true;
        break;
      case '-o':
      case '--output': {
        const v = value();
        if (v === null) return missing();
        args.output = v;
        break;
      }
      case '--model': {
        const v = value();
        if (v === null) return missing();
        args.model = v;
        break;
      }
      case '--provider': {
        const v = value();
        if (v === null) return missing();
        args.provider = v;
        break;
      }
      case '--effort': {
        const v = value();
        if (v === null) return missing();
        if (!isThinkingLevel(v)) {
          return { kind: 'error', message: `--effort must be one of ${THINKING_LEVEL_ORDER.join(', ')}` };
        }
        args.effort = v;
        break;
      }
      case '--duplex':
        args.duplex = true;
        break;
      case '--no-duplex':
        args.duplex = false;
        break;
      case '--permission-mode': {
        const v = value();
        if (v === null) return missing();
        const mode = parsePermissionMode(v);
        if (mode === null) return { kind: 'error', message: `--permission-mode must be one of ${PERMISSION_MODES.join(', ')}` };
        const conflict = choosePermissionMode(mode);
        if (conflict) return conflict;
        break;
      }
      case '--yolo':
      case '--auto':
      case '--dangerously-bypass-permissions':
        return { kind: 'error', message: RETIRED_PERMISSION_FLAGS[arg]! };
      case '--sandbox': {
        const v = value();
        if (v === null) return missing();
        if (!(SANDBOX_RUNGS as readonly string[]).includes(v)) {
          return { kind: 'error', message: `--sandbox must be one of ${SANDBOX_RUNGS.join(', ')}` };
        }
        args.sandbox = v as SandboxRung;
        break;
      }
      case '--no-web-fetch':
        args.noWebFetch = true;
        break;
      case '--max-cost': {
        const v = value();
        if (v === null) return missing();
        const usd = Number(v);
        if (!Number.isFinite(usd) || usd <= 0) {
          return { kind: 'error', message: '--max-cost must be a positive number of US dollars' };
        }
        args.maxCostUsd = usd;
        break;
      }
      case '--resume': {
        const v = value();
        if (v === null) return missing();
        args.resume = v;
        break;
      }
      case '--continue':
        args.continueLast = true;
        break;
      case '-C':
      case '--cd': {
        const v = value();
        if (v === null) return missing();
        args.cd = v;
        break;
      }
      case '--include-reasoning':
        args.includeReasoning = true;
        break;
      case '--help':
      case '-h':
        return { kind: 'help' };
      default:
        if (arg.startsWith('-') && arg !== '-') return { kind: 'error', message: `Unknown option: ${arg}` };
        positionals.push(arg);
    }
  }

  if (positionals.length > 1) {
    return { kind: 'error', message: 'Give the prompt as one argument (quote it), or on stdin' };
  }
  if (args.resume !== undefined && args.continueLast) {
    return { kind: 'error', message: '--resume and --continue cannot be used together' };
  }
  args.prompt = positionals[0];
  return { kind: 'run', args };
}

export function execUsageText(version: string): string {
  return `
cortex exec v${version} - Run Cortex Code without the TUI

Usage:
  cortex exec [options] [prompt]

The prompt comes from the argument, or from stdin when it is omitted or "-".
The final reply goes to stdout; progress goes to stderr.

Options:
  --json                    Write the event stream to stdout as JSONL
  -o, --output <file>       Also write the final reply to a file
  --model <id>              Override the configured model
  --provider <id>           Override the configured provider
  --effort <level>          ${THINKING_LEVEL_ORDER.join(', ')}
  --duplex, --no-duplex     Agent mode (default from config)
  --permission-mode <mode>  ${PERMISSION_MODES.join(', ')}. An explicit flag wins, then a configured
                            default of ask. With neither, the default is auto if the sandbox
                            enforces both filesystem and network restrictions, or ask if not.
                            Prompts are refused: no one is there.
                            Auto: a safety classifier approves in a person's place.
                            Bypass: run everything without asking, except what always
                            needs a person
  --sandbox <rung>          ${SANDBOX_RUNGS.join(', ')} (this run only)
  --no-web-fetch            Disable the built-in WebFetch tool (not network access)
  --max-cost <usd>          Stop the run when spend reaches this
  --resume <session-id>     Continue a saved session
  --continue                Continue the most recent session for this directory
  -C, --cd <dir>            Working directory
  --include-reasoning       Include reasoning events in --json output
  -h, --help                Show this help

Exit codes: 0 completed, 1 failed, 2 usage or setup error, 3 stopped at the classifier's
block limit, 130 SIGINT, 143 SIGTERM.
`.trim();
}
