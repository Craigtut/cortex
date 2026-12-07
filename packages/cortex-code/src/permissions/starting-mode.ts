/**
 * The permission mode a session starts in, for each front end. A flag always
 * wins; the user's configured default (ask or auto, never bypass) comes next.
 */

import type { SandboxStatus } from '@animus-labs/cortex';
import type { ConfiguredPermissionMode } from '../config/permission-settings.js';
import { DEFAULT_PERMISSION_MODE, type PermissionMode } from './mode.js';

/** The interactive session: the flag, else the configured default, else auto. */
export function interactivePermissionMode(
  flag: PermissionMode | undefined,
  configured: ConfiguredPermissionMode | null,
): PermissionMode {
  return flag ?? configured ?? DEFAULT_PERMISSION_MODE;
}

/**
 * `cortex exec`: the flag, else auto only when the sandbox fully contains
 * shell commands. Without that containment nobody is watching and nothing
 * contains a mistaken approval, so auto has to be asked for with `--permission-mode auto`. A
 * configured default of ask still applies; a configured auto does not lift
 * the sandbox condition.
 */
export function execPermissionMode(
  flag: PermissionMode | undefined,
  configured: ConfiguredPermissionMode | null,
  sandbox: SandboxStatus | undefined,
): PermissionMode {
  if (flag !== undefined) return flag;
  if (configured === 'ask') return 'ask';
  return sandboxFullyEnforcing(sandbox) ? 'auto' : 'ask';
}

/** Filesystem and network both enforced by the OS. The broker uses the same test for sandboxed Bash. */
export function sandboxFullyEnforcing(status: SandboxStatus | undefined): boolean {
  return status?.filesystem === 'enforced' && status?.network === 'enforced';
}
