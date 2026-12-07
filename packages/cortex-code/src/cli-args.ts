/**
 * Command-line argument parsing for the interactive `cortex` command.
 *
 * Its own module rather than part of index.ts so a test can drive the real
 * parser: index.ts runs main() on import, so anything defined there can only
 * be exercised by launching the CLI.
 */

import type { SandboxRung } from '@animus-labs/cortex';
import type { DisplayMode } from './config/display-settings.js';
import { PERMISSION_MODES, RETIRED_PERMISSION_FLAGS, parsePermissionMode, type PermissionMode } from './permissions/mode.js';

const SANDBOX_RUNGS: readonly SandboxRung[] = ['restricted', 'workspace', 'trusted', 'off'];

export interface CliArgs {
  resume: string | true | undefined;
  model: string | undefined;
  /** `--permission-mode`, or undefined when it was not passed, which leaves it to the configured default. */
  permissionMode: PermissionMode | undefined;
  updateCheck: boolean;
  sandbox: SandboxRung | undefined;
  /**
   * `--duplex` (true) or `--no-duplex` (false), or undefined when neither was
   * passed. Undefined is meaningful: it is what lets the `agentMode` config
   * key decide, while an explicit flag overrides it in either direction.
   */
  duplex: boolean | undefined;
  /**
   * `--fullscreen` or `--inline` for this session only, or undefined when
   * neither was passed, which leaves it to the `display.mode` config key.
   */
  display: DisplayMode | undefined;
}

export function parseArgs(argv: string[], version: string): CliArgs {
  const args: CliArgs = {
    resume: undefined,
    model: undefined,
    permissionMode: undefined,
    updateCheck: true,
    sandbox: undefined,
    duplex: undefined,
    display: undefined,
  };

  const fail: (message: string) => never = (message) => {
    console.error(message);
    process.exit(1);
  };
  const choosePermissionMode = (mode: PermissionMode): void => {
    if (args.permissionMode !== undefined && args.permissionMode !== mode) {
      fail(`Conflicting permission modes: ${args.permissionMode} and ${mode}. Choose one.`);
    }
    args.permissionMode = mode;
  };

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--resume':
        args.resume = argv[i + 1] && !argv[i + 1]!.startsWith('--')
          ? argv[++i]
          : true;
        break;
      case '--model':
        args.model = argv[++i];
        break;
      case '--permission-mode': {
        const mode = parsePermissionMode(argv[i + 1]);
        if (mode === null) fail(`--permission-mode must be one of ${PERMISSION_MODES.join(', ')}`);
        i += 1;
        choosePermissionMode(mode);
        break;
      }
      case '--sandbox': {
        const rung = SANDBOX_RUNGS.find(value => value === argv[i + 1]);
        if (rung === undefined) fail(`--sandbox must be one of ${SANDBOX_RUNGS.join(', ')}`);
        args.sandbox = rung;
        i += 1;
        break;
      }
      case '--duplex':
        args.duplex = true;
        break;
      case '--no-duplex':
        args.duplex = false;
        break;
      case '--fullscreen':
        args.display = 'fullscreen';
        break;
      case '--inline':
        args.display = 'inline';
        break;
      case '--no-update-check':
        args.updateCheck = false;
        break;
      case '--help':
      case '-h':
        console.log(usageText(version));
        process.exit(0);
        break;
      case '--version':
      case '-v':
        console.log(`cortex v${version}`);
        process.exit(0);
        break;
      default:
        if (arg !== undefined && RETIRED_PERMISSION_FLAGS[arg]) fail(RETIRED_PERMISSION_FLAGS[arg]);
        console.error(`Unknown argument: ${arg}`);
        console.log(usageText(version));
        process.exit(1);
    }
  }

  return args;
}

export function usageText(version: string): string {
  return `
cortex v${version} - Terminal-based coding agent

Usage:
  cortex                                    Start interactive session
  cortex-code                               Start interactive session
  cortex complete [options] <prompt>        Run one lightweight completion
  cortex exec [options] [prompt]            Run without the TUI (see cortex exec --help)
  cortex --resume [session-id]              Resume last (or specific) session
  cortex --model <model>                    Override default model
  cortex --permission-mode <mode>           Start in ask, auto (default) or bypass mode.
                                            Bypass runs everything without asking, except
                                            what always needs you
  cortex --sandbox <rung>                 Set the sandbox for this session: ${SANDBOX_RUNGS.join(", ")}
  cortex --duplex                           Run the talker/reasoner duplex agent
  cortex --no-duplex                        Force the single-loop agent (default)
  cortex --fullscreen                       Use the fullscreen display for this session (default)
  cortex --inline                           Use the inline display (terminal scrollback) for this session
  cortex --no-update-check                  Skip the startup check for newer versions
  cortex --help                             Show this help
  cortex --version                          Show version
`.trim();
}
