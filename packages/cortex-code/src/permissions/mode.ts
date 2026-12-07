/**
 * Permission modes: who approves what the agent does.
 *
 * - ask: a person approves edits and every command that is not read-only.
 * - auto: the action classifier approves in the person's place; a person is
 *   asked only for what a model may not decide.
 * - bypass: everything runs, except what needs a person in every mode.
 *
 * The catastrophic floor and the person-only actions hold in all three.
 */

export const PERMISSION_MODES = ['ask', 'auto', 'bypass'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * Flags that chose a mode before `--permission-mode` was the only way, with
 * the one line that says what to type instead.
 */
export const RETIRED_PERMISSION_FLAGS: Readonly<Record<string, string>> = {
  '--yolo': '--yolo was replaced by --permission-mode bypass.',
  '--dangerously-bypass-permissions': '--dangerously-bypass-permissions was replaced by --permission-mode bypass.',
  '--auto': '--auto was replaced by --permission-mode auto.',
};

/** Said when a session starts in bypass, so a pasted command line cannot turn it on unnoticed. */
export const BYPASS_START_WARNING =
  'Permission mode: bypass. Nothing asks before running, except what always needs a person (the floor, sensitive locations, leaving the sandbox, deleting the project).';

export const DEFAULT_PERMISSION_MODE: PermissionMode = 'auto';

export function parsePermissionMode(value: unknown): PermissionMode | null {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value)
    ? (value as PermissionMode)
    : null;
}

/**
 * The mode a quick toggle moves to. It only ever moves between ask and auto:
 * bypass is entered deliberately, never by cycling past it.
 */
export function toggledPermissionMode(mode: PermissionMode): PermissionMode {
  return mode === 'ask' ? 'auto' : 'ask';
}

export const PERMISSION_MODE_SUMMARY: Record<PermissionMode, string> = {
  ask: 'You approve edits and commands',
  auto: 'A safety classifier approves routine work; you are asked about the rest',
  bypass: 'Everything runs without asking, except what always needs you',
};
