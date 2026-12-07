import { homedir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import {
  assessBashCommand,
  BASH_ESCALATION_PERMISSION_NAME,
  describeConcern,
  TOOL_NAMES,
  type CommandAssessment,
  type Concern,
} from '@animus-labs/cortex';
import type { PermissionMode } from './mode.js';
import type { PermissionDecision } from './rules.js';
import {
  bashConfigTreeWrite,
  cortexConfigTrees,
  cortexSensitiveExtras,
  isSensitiveConcern,
  sensitiveFileAccess,
  type SensitiveAccessScope,
} from './sensitive-access.js';
import {
  fileToolTarget,
  globSearchRoot,
  grepSearchRoot,
  realpathOrSelf,
  resolvedTargetCandidates,
} from './tool-targets.js';

export type PreflightOutcome =
  | { decision: 'allow' }
  | { decision: 'block'; reason?: string }
  | {
      decision: 'prompt';
      /** Why a person is being asked, in plain language, for the prompt to show. */
      notes?: string[];
      /** True when the answer covers this one call only: no "always allow" is offered. */
      onceOnly?: boolean;
    }
  | {
      /** The action classifier decides, in the person's place. */
      decision: 'judge';
      /** What the deterministic checks found, for the classifier and for a prompt that follows. */
      notes?: string[];
      /**
       * What a classifier block means: the call is blocked, or a person is
       * asked (for the actions where a model's "no" should not be final and
       * its "yes" is not needed to protect anything else).
       */
      ifBlocked: 'block' | 'ask';
      /**
       * Set for a Read outside the project: the file, with links followed.
       * When the classifier allows the read, the caller may remember the
       * file's folder so later reads there are not judged again.
       */
      readTarget?: string;
    };

export interface PreflightDeps {
  mode: PermissionMode;
  cwd: string;
  /**
   * Resolve persisted/session rules for a call (already containment-aware).
   * `narrowOnly` leaves out Bash allow rules broad enough to approve anything
   * (`*`, a shell, an interpreter, a package runner): in auto mode a rule
   * skips the classifier, so such a rule would switch it off.
   */
  matchRule: (toolName: string, toolArgs: unknown, options?: { narrowOnly?: boolean }) => Promise<PermissionDecision | null>;
  /**
   * Folders outside the project a file tool may read without asking: `roots`
   * at any depth (toolchain folders), `directories` for the files directly in
   * them (granted earlier this session). Absent: only the project.
   */
  readGrants?: { roots: readonly string[]; directories: readonly string[] };
  /** True when the call is a read-only op contained in the workspace. */
  isReadOnlyInProject: (toolName: string, toolArgs: unknown) => Promise<boolean>;
  /** Home directory override; defaults to os.homedir(). Injectable for tests. */
  home?: string;
  /**
   * What a Bash command would do, as Cortex reads it. Defaults to Cortex's
   * `assessBashCommand`. Reading commands is Cortex's job and is tested there;
   * this flow only decides who approves what the assessment reports.
   */
  assessBash?: (command: string) => Promise<CommandAssessment>;
  /**
   * True when the OS sandbox is enforcing filesystem containment for shell
   * commands. A Bash call that clears the catastrophic floor, any deny rule
   * and the rungs that need a person then auto-runs inside the boundary
   * instead of prompting.
   */
  sandboxBashEnforced?: boolean;
  /**
   * True when the unified network policy gates WebFetch in-process (an active
   * sandbox policy projects into the tool). The per-host network decision is
   * then the control, so the per-call tool prompt would be a second ask for
   * the same question and is skipped. Deny rules still block above.
   */
  webFetchNetworkGated?: boolean;
  /**
   * The active sandbox policy's filesystem deny sets, projected onto the
   * in-process file tools. The OS sandbox denies a shell these paths (rc
   * files, git hooks/config, secret stores, the Cortex config tree), but
   * Write/Edit/UndoEdit/Read (and Glob's listing) run in-process on fs and
   * bypass that boundary, so the same sets block them here, in every mode. Absent
   * when the sandbox is off. The wider sensitive locations (rung 1d) still ask
   * a person then: they do not depend on the sandbox.
   */
  sandboxDenyWrite?: readonly string[];
  sandboxDenyRead?: readonly string[];
  /**
   * The active sandbox policy's writableRoots (absolute paths), projected onto
   * the in-process write tools as a POSITIVE floor. The OS sandbox confines a
   * shell to write only inside these roots (an allowlist), but Write/Edit/
   * UndoEdit run in-process on fs and would auto-approve a write to any path a
   * denylist did not enumerate. This mirrors the shell's confinement: a write
   * whose resolved target lands outside every root leaves the workspace, so it
   * must not auto-approve. Present only when a policy is active; absent when the
   * sandbox is off, leaving in-process write behavior unchanged.
   */
  sandboxWritableRoots?: readonly string[];
  /**
   * True when the OS sandbox FULLY enforces filesystem containment
   * (`status.filesystem === 'enforced'`) and a policy is active. Reads are
   * then broad by design (sandboxing.md: "read broadly, write workspace"):
   * the policy's denyRead is the only read-side restriction, enforced
   * in-process for Read/Glob (1c) and by the kernel for Grep's ripgrep. So
   * the read-only tools auto-approve ANYWHERE, matching what the sandboxed
   * shell can already see, instead of only inside the workspace. False or
   * absent (sandbox off, or a partial backend) keeps the conservative
   * workspace-only auto-approve.
   */
  sandboxReadsBroad?: boolean;
}

const IN_PROCESS_WRITE_TOOLS = new Set(['Write', 'Edit', 'UndoEdit']);
/** Edit reads the target to apply its replacement, so it is on both lists. */
const IN_PROCESS_READ_TOOLS = new Set(['Read', 'Edit']);
/** Glob enumerates filenames under a directory in-process (no subprocess). */
const IN_PROCESS_LIST_TOOLS = new Set(['Glob']);
/**
 * The read-only tools eligible for the sandbox-broad auto-approve (4). Edit
 * is excluded despite being on the read list: it writes, and the write
 * floors govern it.
 */
const SANDBOX_BROAD_READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);

// macOS (APFS) and Windows default to case-insensitive filesystems, so a write
// to a case-variant of a not-yet-existing protected path (~/.ZPROFILE for
// ~/.zprofile) would fold onto the real file while a case-sensitive compare
// missed it. Fold both sides there so the floor cannot be dodged by spelling.
// Existing targets are already case-normalized by realpath; this covers the
// not-yet-created leaf.
const FS_CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';
function foldPathCase(p: string): string {
  return FS_CASE_INSENSITIVE ? p.toLowerCase() : p;
}

/**
 * Strip a single trailing path separator so an at-or-under comparison built as
 * `p + sep` does not become a double separator that never matches. A root or
 * protected path configured as "/workspace/" would otherwise never contain
 * "/workspace/src". The filesystem root ("/" alone) is left as-is: reducing it
 * to "" would make every absolute path compare as under it.
 */
function stripTrailingSep(p: string): string {
  return p.length > 1 && p.endsWith(sep) ? p.slice(0, -1) : p;
}

/** Fold case (on case-insensitive FS) and drop a trailing separator. */
function normalizeBoundary(p: string): string {
  return stripTrailingSep(foldPathCase(p));
}

/** True when any candidate form of the target is at or under any protected path. */
function targetsProtectedPath(candidates: string[], protectedPaths: readonly string[]): boolean {
  const resolved = protectedPaths.flatMap((p) => [p, realpathOrSelf(p)]).map(normalizeBoundary);
  for (const c of candidates) {
    const cf = foldPathCase(c);
    for (const p of resolved) {
      if (cf === p || cf.startsWith(p + sep)) return true;
    }
  }
  return false;
}

/**
 * True only when EVERY symlink-resolved form of the target sits at or under some
 * writable root. Mirrors targetsProtectedPath's walk (at-or-under with the path
 * separator, case-folded on case-insensitive filesystems) but with "within"
 * semantics: if any candidate escapes every root, the write leaves the workspace.
 * That is what catches a workspace symlink whose real target is outside, the
 * lexical form looks contained while the realpath candidate does not. Roots are
 * canonicalized too, so a symlinked workspace root (/workspace -> /private/...)
 * still contains its own files.
 */
function isWithinRoots(candidates: string[], roots: readonly string[]): boolean {
  const resolvedRoots = roots.flatMap((r) => [r, realpathOrSelf(r)]).map(normalizeBoundary);
  for (const c of candidates) {
    const cf = foldPathCase(c);
    const within = resolvedRoots.some((r) => cf === r || cf.startsWith(r + sep));
    if (!within) return false;
  }
  return true;
}

/**
 * True when a file-writing tool targets Cortex's own config tree (~/.cortex or
 * the project .cortex), which holds config, permission rules, network grants,
 * and stored credentials. The OS sandbox denies a shell from writing these; the
 * in-process file tools bypass that boundary, so this closes the same hole.
 * Unconditional: it holds even when the sandbox is off.
 */
function isProtectedConfigWrite(toolName: string, toolArgs: unknown, scope: SensitiveAccessScope): boolean {
  if (!IN_PROCESS_WRITE_TOOLS.has(toolName)) return false;
  const target = fileToolTarget(toolArgs);
  if (!target) return false;
  return targetsProtectedPath(resolvedTargetCandidates(target, scope.cwd), cortexConfigTrees(scope));
}

/**
 * Project the active sandbox policy's denyWrite/denyRead onto the in-process
 * file tools, so a prompt-injected Write cannot land on ~/.zshrc or .git/hooks
 * just because it skipped the shell. Returns the self-explaining block reason,
 * or null when the call is not denied by the policy.
 */
function sandboxPolicyFileDenial(
  toolName: string,
  toolArgs: unknown,
  deps: PreflightDeps,
): string | null {
  const denyWrite = deps.sandboxDenyWrite ?? [];
  const denyRead = deps.sandboxDenyRead ?? [];

  // Glob lists filenames in-process; its search root is a read target, so an
  // enumeration rooted at or under a denyRead path (e.g. ~/.ssh) would reveal
  // key filenames just by skipping the shell. Project denyRead onto it too.
  if (denyRead.length > 0 && IN_PROCESS_LIST_TOOLS.has(toolName)) {
    const root = globSearchRoot(toolArgs, deps.cwd);
    if (targetsProtectedPath(resolvedTargetCandidates(root, deps.cwd), denyRead)) {
      return `Blocked by sandbox policy: listing ${root} is read-protected`;
    }
    return null;
  }

  const checksWrite = denyWrite.length > 0 && IN_PROCESS_WRITE_TOOLS.has(toolName);
  const checksRead = denyRead.length > 0 && IN_PROCESS_READ_TOOLS.has(toolName);
  if (!checksWrite && !checksRead) return null;

  const target = fileToolTarget(toolArgs);
  if (!target) return null;

  const candidates = resolvedTargetCandidates(target, deps.cwd);
  if (checksWrite && targetsProtectedPath(candidates, denyWrite)) {
    return `Blocked by sandbox policy: ${target} is write-protected`;
  }
  if (checksRead && targetsProtectedPath(candidates, denyRead)) {
    return `Blocked by sandbox policy: ${target} is read-protected`;
  }
  return null;
}

/**
 * Who approves access to a sensitive location (rung 1d). A deny rule blocks
 * without asking, and nothing approves it automatically. In ask and auto a
 * person decides, for this one call. In bypass the person has said not to be
 * asked, so the classifier looks first and a person is asked only if it blocks.
 */
async function approveSensitiveAccess(
  toolName: string,
  toolArgs: unknown,
  notes: string[],
  deps: PreflightDeps,
): Promise<PreflightOutcome> {
  // Deny rules for a shell command are written for Bash, escalated or not.
  const ruleTool = toolName === BASH_ESCALATION_PERMISSION_NAME ? 'Bash' : toolName;
  if (await deps.matchRule(ruleTool, toolArgs) === 'deny') {
    return { decision: 'block', reason: 'Denied by permission rule' };
  }
  // Leaving the sandbox is a person's decision in every mode (1f), so an
  // escalated command never goes to the classifier.
  if (deps.mode === 'bypass' && toolName !== BASH_ESCALATION_PERMISSION_NAME) {
    return { decision: 'judge', notes, ifBlocked: 'ask' };
  }
  return { decision: 'prompt', notes, onceOnly: true };
}

/**
 * Deterministic permission decision, ordered by trust floor. The first rungs
 * hold in every mode; the mode decides the rest.
 *
 *   1. Refused Bash command       -> block   (never overridable; covers escalation too:
 *                                             the catastrophic floor and any parsed
 *                                             write into a system directory)
 *   1b. Write to Cortex config    -> block   (never overridable; by a file tool or a Bash command)
 *   1c. Sandbox policy deny path  -> block   (in-process file tool on a denyWrite/denyRead path)
 *   1d. Sensitive location        -> prompt  (a write to a persistence location or a read of a
 *                                             credential store, by a file tool or a Bash
 *                                             command, in every sandbox state; once only;
 *                                             deny rules block. Bypass: classifier, then a person)
 *   1e. Write outside roots       -> rule|prompt (in-process write leaving the writable roots)
 *   1f. Sandbox escalation        -> prompt  (Bash deny rules still block; nothing auto-approves)
 *   1g. Person-only Bash concern  -> prompt  (deleting the project, a destructive command
 *                                             whose target could be a protected directory;
 *                                             no mode, sandbox or allow rule approves it)
 *   2. Deny rule                  -> block   (in every mode, bypass included)
 *   2b. Destructive, target unknown -> ask: prompt; auto and bypass: classifier, then a person
 *   3. Bypass                     -> allow   (a command that could not be fully read goes to
 *                                             the classifier first, then a person)
 *   4. Read-only                  -> allow   (a file tool reading inside the project, or
 *                                             anywhere the sandbox lets the shell read; a Bash
 *                                             command the assessment proves read-only)
 *   4b. WebFetch, network-gated   -> allow   (the per-host network decision is the control)
 *   5. Allow rule                 -> allow   (auto ignores Bash rules broad enough to approve anything)
 *   6. Auto                       -> Bash, input typed into a background process, a write
 *                                    or read outside the project, WebFetch: classifier.
 *                                    A write inside the project: allow.
 *                                    Anything else (an MCP tool): prompt.
 *   7. Ask                        -> prompt  (sandboxed Bash included: the sandbox does not
 *                                             contain a deleted project file or a force push)
 *
 * A `prompt` with nobody to answer (headless) is a refusal; the caller does
 * that. A `judge` is the caller's too: this function calls no model.
 *
 * Pure of UI and locking: the caller owns prompting and the prompt mutex, and
 * re-invokes this after waiting on the lock (a prior prompt may have added a
 * rule that now covers the call).
 */
export async function preflightPermission(
  toolName: string,
  toolArgs: unknown,
  deps: PreflightDeps,
): Promise<PreflightOutcome> {
  const scope: SensitiveAccessScope = { home: deps.home ?? homedir(), cwd: deps.cwd };

  // 1. Catastrophic Bash commands (e.g. rm -rf /) are blocked unconditionally,
  //    ahead of every mode, the read-only shortcut, and any allow rule. Applies
  //    equally to escalation requests: a catastrophic command can never leave
  //    the sandbox, whoever asks.
  //    The assessment also reports concerns: facts about the command that
  //    someone has to judge. This flow is that judge (the Bash tool is told so
  //    with `bash.concernsGated`), so each rung below decides who approves them.
  //    Text typed into a background process (TaskOutput `send`) is assessed
  //    as the shell command it may be: a shell left running in the background
  //    would otherwise take any command with nothing having read it. It is
  //    never taken as proven read-only, since what reads it may not be a shell.
  let concerns: Concern[] = [];
  let readOnly = false;
  const typedInput = taskInput(toolName, toolArgs);
  if (toolName === 'Bash' || toolName === BASH_ESCALATION_PERMISSION_NAME || typedInput !== null) {
    const command = typedInput ?? String((toolArgs as Record<string, unknown>)['command'] ?? '');
    const assessment = deps.assessBash
      ? await deps.assessBash(command)
      : await assessBashCommand(command, {
        cwd: deps.cwd,
        projectRoots: [deps.cwd],
        home: scope.home,
        ...cortexSensitiveExtras(scope),
      });
    if (assessment.refusal) return { decision: 'block', reason: assessment.refusal.reason };
    concerns = assessment.concerns;
    readOnly = typedInput === null && assessment.readOnly === true && concerns.length === 0;
  }
  const found = [
    ...(typedInput !== null ? ['It types this into a background process the agent started earlier.'] : []),
    ...concerns.map(describeConcern),
  ];
  const notes = found.length > 0 ? { notes: found } : {};

  // 1b. Protected writes: never let a tool write Cortex's own config,
  //     permission rules, network grants, or credentials. The OS sandbox denies
  //     this for shell, but not when it is off, and the in-process tools bypass
  //     it, so a prompt-injected Write or `echo >` could otherwise forge a grant
  //     or disable the sandbox. Bash is caught by the assessment's sensitive-write
  //     concern, which Cortex reports for these trees as Cortex Code's extras.
  if (isProtectedConfigWrite(toolName, toolArgs, scope) || bashConfigTreeWrite(concerns, scope) !== null) {
    return { decision: 'block', reason: 'Writing Cortex configuration or credentials is not allowed' };
  }

  // 1c. Sandbox policy projection: the OS boundary denies a shell the policy's
  //     denyWrite/denyRead paths; the in-process file tools bypass it, so the
  //     same sets block them here, in every mode, like the config floor. Symlinks
  //     are resolved, so a workspace link into ~/.zshrc does not slip through.
  const policyDenial = sandboxPolicyFileDenial(toolName, toolArgs, deps);
  if (policyDenial) return { decision: 'block', reason: policyDenial };

  // 1d. Sensitive locations: a write where a file runs later without asking
  //     (shell startup files, git hooks, config that runs commands) or a read
  //     of keys and tokens. These are where an injected instruction most wants
  //     to reach, and with the sandbox off nothing else stands in the way, so
  //     they need a person in every sandbox state. Above the write floor (1e),
  //     whose allow rule must not approve them.
  const sensitiveNotes = concerns.some(isSensitiveConcern)
    ? concerns.map(describeConcern)
    : sensitiveFileAccess(toolName, toolArgs, scope);
  if (sensitiveNotes.length > 0) return approveSensitiveAccess(toolName, toolArgs, sensitiveNotes, deps);

  // 1e. Positive write floor: the sandboxed shell may write ONLY inside the
  //     policy's writableRoots (an allowlist), but the in-process write tools run
  //     on fs and a denylist (1c) cannot enumerate every dangerous target outside
  //     the workspace (~/.local/bin on PATH, ~/.claude hooks, cron dirs). So a
  //     write whose resolved target escapes every writable root is treated like
  //     the shell could never make it: it must NOT ride bypass (3) or the read-only
  //     shortcut (4). It still yields to the deny/config/catastrophic floors above.
  //     Require a real decision: an explicit deny blocks, an explicit allow rule
  //     for that path is honored, otherwise prompt. Symlinks are resolved first,
  //     so a workspace link whose real target is outside counts as outside.
  //     Gate on policy PRESENCE, not root count: the Restricted rung ships an
  //     EMPTY writableRoots (write nowhere), and treating that like "sandbox off"
  //     would leave the most locked-down rung with NO in-process write floor at
  //     all (every write is outside zero roots, so all correctly prompt). Absent
  //     (undefined) means the sandbox is off: no floor. In-workspace writes fall
  //     through to the normal flow (bypass may still allow them).
  const writableRoots = deps.sandboxWritableRoots;
  if (writableRoots !== undefined && IN_PROCESS_WRITE_TOOLS.has(toolName)) {
    const target = fileToolTarget(toolArgs);
    if (target) {
      const candidates = resolvedTargetCandidates(target, deps.cwd);
      if (!isWithinRoots(candidates, writableRoots)) {
        const rule = await deps.matchRule(toolName, toolArgs);
        if (rule === 'deny') return { decision: 'block', reason: 'Denied by permission rule' };
        if (rule === 'allow') return { decision: 'allow' };
        return { decision: 'prompt' };
      }
    }
  }

  // 1f. Sandbox escalation: the model asking to run ONE command outside the OS
  //     boundary. A deliberate exit from containment, so it is always a fresh
  //     human decision: no mode, no classifier verdict, no allow rule, and not the
  //     read-only shortcut never auto-approve it. Deny rules written for plain
  //     Bash still apply (escalating must not turn a hard deny into a prompt).
  if (toolName === BASH_ESCALATION_PERMISSION_NAME) {
    const bashRule = await deps.matchRule('Bash', toolArgs);
    if (bashRule === 'deny') return { decision: 'block', reason: 'Denied by permission rule' };
    return { decision: 'prompt', ...notes };
  }

  // 1g. A concern only a person may approve: recursively deleting the project,
  //     a folder above it or a top-level home folder, or a destructive command
  //     whose target could turn out to be a protected directory. The sandbox
  //     does not contain these (the project is writable inside it), and a
  //     classifier's allow is not enough, so no mode and no
  //     allow rules never approve one. With no one to ask, the call is blocked.
  if (concerns.some(concern => concern.humanOnly)) {
    const bashRule = await deps.matchRule('Bash', toolArgs);
    if (bashRule === 'deny') return { decision: 'block', reason: 'Denied by permission rule' };
    return { decision: 'prompt', ...notes, onceOnly: true };
  }

  // 2. A deny rule holds in every mode. It is the person's own "never", and
  //    bypass is a choice not to be asked, not a choice to be overruled.
  const rule = await deps.matchRule(toolName, toolArgs, { narrowOnly: deps.mode === 'auto' });
  if (rule === 'deny') return { decision: 'block', reason: 'Denied by permission rule' };

  // 2b. A destructive command whose target cannot be worked out, where the
  //     worst case is not a protected directory (that one is 1g). Nothing can
  //     say what it deletes, so no rule and no mode waves it through: a person
  //     in ask; in auto and bypass the classifier, and a person if it blocks.
  if (concerns.some(concern => concern.kind === 'destructive-unresolved-target')) {
    if (deps.mode === 'ask') return { decision: 'prompt', ...notes };
    return { decision: 'judge', ...notes, ifBlocked: 'ask' };
  }

  // 3. Bypass runs everything below the rungs above. One exception: a command
  //    that could not be fully read is where a disguised wipe hides from the
  //    floor, so the classifier looks at it, and a person decides if it blocks.
  if (deps.mode === 'bypass') {
    if (concerns.some(concern => concern.kind === 'uncertain')) return { decision: 'judge', ...notes, ifBlocked: 'ask' };
    return { decision: 'allow' };
  }

  // 4. Read-only calls run. Under full OS filesystem enforcement the policy is
  //    the read control: reads are broad by design ("read broadly, write
  //    workspace"), with denyRead the only read-side restriction, already
  //    applied in-process above (1c) for Read/Glob and by the kernel for Grep's
  //    sandboxed ripgrep. So reads run without a prompt anywhere the shell
  //    could already look. Without that enforcement, only reads contained in
  //    the workspace run. A Bash command runs when Cortex proves it read-only,
  //    which it never does for a command with a concern.
  if (deps.sandboxReadsBroad && SANDBOX_BROAD_READ_TOOLS.has(toolName)) {
    return { decision: 'allow' };
  }
  if (toolName === 'Bash' && readOnly) return { decision: 'allow' };
  // Reading what a background task printed changes nothing.
  if (toolName === TOOL_NAMES.TaskOutput && taskAction(toolArgs) === 'poll') return { decision: 'allow' };
  if (concerns.length === 0 && await deps.isReadOnlyInProject(toolName, toolArgs)) return { decision: 'allow' };
  // A read where reading was granted: a toolchain folder, or a folder the
  // classifier has already allowed a read from this session. Credential
  // stores were stopped at 1d, deny rules at 2.
  if (SANDBOX_BROAD_READ_TOOLS.has(toolName) && readIsGranted(toolName, toolArgs, deps)) return { decision: 'allow' };

  // 4b. When the network policy gates each fetch by host (one decision shared
  //     with shell egress), that gate is the control and the tool call runs.
  if (deps.webFetchNetworkGated && toolName === 'WebFetch') return { decision: 'allow' };

  // 5. Explicit allow rule.
  if (rule === 'allow') return { decision: 'allow' };

  // 6. Auto: the classifier decides in the person's place where the question
  //    is "did they ask for this?". Sandboxed Bash goes to it too: the sandbox
  //    keeps a command inside the project, not from deleting what is in it.
  if (deps.mode === 'auto') {
    if (toolName === 'Bash' || typedInput !== null) return { decision: 'judge', ...notes, ifBlocked: 'block' };
    // Stopping a background task the agent itself started.
    if (toolName === TOOL_NAMES.TaskOutput && taskAction(toolArgs) === 'kill') return { decision: 'allow' };
    const outside = outsideProjectNote(toolName, toolArgs, deps.cwd);
    if (IN_PROCESS_WRITE_TOOLS.has(toolName)) {
      return outside === null ? { decision: 'allow' } : { decision: 'judge', notes: [outside], ifBlocked: 'block' };
    }
    if (SANDBOX_BROAD_READ_TOOLS.has(toolName) && outside !== null) {
      const readTarget = toolName === TOOL_NAMES.Read ? realpathOrSelf(resolvedReadTarget(toolName, toolArgs, deps.cwd)) : null;
      return { decision: 'judge', notes: [outside], ifBlocked: 'block', ...(readTarget ? { readTarget } : {}) };
    }
    if (toolName === 'WebFetch') return { decision: 'judge', ifBlocked: 'block' };
    // An MCP tool or anything else: what it does is not known here.
    return { decision: 'prompt' };
  }

  // 7. Ask: a person decides.
  return { decision: 'prompt', ...notes };
}

function taskAction(toolArgs: unknown): string {
  return String((toolArgs as Record<string, unknown> | null)?.['action'] ?? '');
}

/** The text a TaskOutput `send` types into a background process, else null. */
function taskInput(toolName: string, toolArgs: unknown): string | null {
  if (toolName !== TOOL_NAMES.TaskOutput || taskAction(toolArgs) !== 'send') return null;
  return String((toolArgs as Record<string, unknown>)['input'] ?? '');
}

/** What a file tool reads or writes: the file, or the folder a search starts from. '' when the call names none. */
function resolvedReadTarget(toolName: string, toolArgs: unknown, cwd: string): string {
  if (toolName === TOOL_NAMES.Glob) return globSearchRoot(toolArgs, cwd);
  if (toolName === TOOL_NAMES.Grep) return grepSearchRoot(toolArgs, cwd);
  const target = fileToolTarget(toolArgs);
  return target ? resolve(cwd, target) : '';
}

/**
 * True when every form of a read's target (as written and with links
 * followed) is inside a granted root, or, for a single file, directly in a
 * granted folder. A search is never covered by a folder grant: it reads
 * everything below.
 */
function readIsGranted(toolName: string, toolArgs: unknown, deps: PreflightDeps): boolean {
  const grants = deps.readGrants;
  if (!grants) return false;
  const target = resolvedReadTarget(toolName, toolArgs, deps.cwd);
  if (!target) return false;
  const candidates = resolvedTargetCandidates(target, deps.cwd);
  if (grants.roots.length > 0 && isWithinRoots(candidates, grants.roots)) return true;
  if (toolName !== TOOL_NAMES.Read || grants.directories.length === 0) return false;
  const folders = new Set(grants.directories.flatMap(folder => [folder, realpathOrSelf(folder)]).map(foldPathCase));
  return candidates.every(candidate => folders.has(foldPathCase(dirname(candidate))));
}

/**
 * A plain sentence when a file tool's target is outside the project, else
 * null. Links are followed, so a link in the project that points out of it
 * counts as outside.
 */
function outsideProjectNote(toolName: string, toolArgs: unknown, cwd: string): string | null {
  const target = resolvedReadTarget(toolName, toolArgs, cwd);
  if (!target) return null;
  if (isWithinRoots(resolvedTargetCandidates(target, cwd), [cwd])) return null;
  return `It ${IN_PROCESS_WRITE_TOOLS.has(toolName) ? 'writes' : 'reads'} outside the project: ${target}.`;
}
