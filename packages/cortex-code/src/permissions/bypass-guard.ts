/**
 * Whether this process may run with permissions bypassed.
 *
 * Bypass as root on a real machine puts every command one bad call away
 * from the whole system, so it is refused there. Inside a container root is
 * the norm and the container is the boundary, so it is allowed. Windows has
 * no uid, so nothing is refused there.
 */

import { detectContainer, type ContainerDetection } from '../utils/container.js';

export interface BypassGuardInputs {
  platform: NodeJS.Platform;
  /** `process.getuid`, which is undefined on Windows. */
  getuid: (() => number) | undefined;
  detectContainer: () => Promise<ContainerDetection>;
}

const defaultInputs = (): BypassGuardInputs => ({
  platform: process.platform,
  getuid: process.getuid?.bind(process),
  detectContainer: () => detectContainer(),
});

export const BYPASS_AS_ROOT_REFUSAL =
  'Refusing to bypass permissions as root outside a container. Run as a normal user, or inside a container.';

/** Null when bypass may start, otherwise the one line that says why not. */
export async function bypassRefusal(inputs: Partial<BypassGuardInputs> = {}): Promise<string | null> {
  const { platform, getuid, detectContainer: detect } = { ...defaultInputs(), ...inputs };
  if (platform === 'win32' || getuid === undefined) return null;
  if (getuid() !== 0) return null;
  const container = await detect();
  return container.inContainer ? null : BYPASS_AS_ROOT_REFUSAL;
}
