/**
 * Catastrophic-command hard floor.
 *
 * Some shell commands do irreparable, machine-wide damage: wiping the
 * filesystem root or a top-level system directory, deleting the entire home
 * directory, overwriting a raw disk, or fork-bombing the host. These must
 * NEVER run: before yolo/auto-approve modes, before any allow rule, and
 * despite explicit user approval. `findCatastrophicCommand` is the single
 * shared detector both the framework Bash tool (`safety.ts`) and downstream
 * permission systems (cortex-code `resolvePermission`) call first, with no
 * override path.
 *
 * Detection is structural, not regex-on-strings:
 *  1. The command is split into simple-commands (quote-aware, newline-aware,
 *     recursing into `$(...)`/backtick substitutions) via splitBashCommand.
 *  2. Each simple-command is tokenized with a quote-aware word tokenizer, so
 *     `\rm`, `"rm"`, `r""m` and `command rm` all resolve to the verb `rm`.
 *     Leading env assignments, control-flow words, and exec wrappers
 *     (sudo/env/nice/timeout/xargs/...) are unwrapped first.
 *  3. Destructive operations are identified per platform from a declarative
 *     verb table (recursive rm, shred, find -delete, dd onto a device, mkfs,
 *     recursive chmod/chown, Remove-Item -Recurse, Format-Volume, del /s, ...).
 *  4. Operand paths are canonicalized lexically: `~`/`$HOME`/`%USERPROFILE%`
 *     expand from ctx.home, relative paths resolve against ctx.cwd (tracking
 *     `cd` across chained commands), `.`/`..` collapse, and a trailing glob
 *     resolves to its parent directory (with glob patterns also matched
 *     against protected names, so `rm -rf /usr*` cannot slip past). Resolved
 *     absolute paths, not strings, are compared against the protected sets.
 *  5. Fail closed: a destructive operation whose operand is not statically
 *     resolvable (variables, command substitution, xargs/stdin-supplied
 *     paths, brace ranges, unknown cwd) is hard-blocked with an actionable
 *     reason instructing the agent to re-issue with a concrete path.
 *
 * The floor protects the COMPUTER's integrity, not the project: deep paths
 * inside home or the workspace (`~/project/dist`, `./build`, `node_modules`)
 * intentionally pass through to the normal permission flow.
 *
 * Purely lexical: no filesystem access, so it is deterministic and can be
 * exercised for any platform by injecting `ctx.platform`.
 */

import { findDiskDestruction, isDiskTool } from './disk-tools.js';
import { newWord, SUBSTITUTION_MARKER, tokenizeWords, type ShellWord } from './floor-words.js';
import {
  evaluateTargetText,
  evaluateTargetWord,
  isCaseFold,
  isDeviceText,
  pathModFor,
  WINDOWS_DEVICE_RE,
  WINDOWS_DRIVE_ROOT_RE,
  type EvalContext,
  type TargetEval,
} from './protected-targets.js';
import { splitBashCommand } from './split-command.js';
import { commandsLaunchedBy } from './windows-launchers.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type CatastrophicCategory =
  | 'filesystem-root'
  | 'system-directory'
  | 'home-root'
  | 'block-device'
  | 'fork-bomb'
  | 'unresolved-target';

export interface CatastrophicContext {
  /** Directory relative operands resolve against (the shell's cwd). */
  cwd: string;
  /** The user's home directory (expands ~, $HOME, %USERPROFILE%). */
  home: string;
  /** Platform to evaluate under. Defaults to process.platform. */
  platform?: NodeJS.Platform | undefined;
}

export interface CatastrophicFinding {
  blocked: true;
  category: CatastrophicCategory;
  /** Agent-facing, actionable explanation of the block. */
  reason: string;
}


// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------


const MAX_RECURSION_DEPTH = 5;

/** Invisible Unicode characters used for obfuscation (mirrors obfuscation.ts). */
const INVISIBLE_CHARS_RE =
  /[\u200B-\u200F\u2028-\u202F\uFEFF\u00AD\u034F\u061C\u180E\u2060-\u2069\uFFF9-\uFFFB\u{E0001}-\u{E007F}\u{FE00}-\u{FE0F}]/gu;

/** Wrappers that exec their remaining arguments as a command. */
const EXEC_WRAPPERS = new Set([
  'sudo', 'doas', 'pkexec', 'env', 'nice', 'nohup', 'timeout', 'time',
  'stdbuf', 'ionice', 'setsid', 'command', 'builtin', 'exec', 'xargs',
  'chronic', 'unbuffer',
]);

/** Wrapper flags that consume a separate value argument. */
const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U', '-r', '-t',
    '--user', '--group', '--host', '--prompt', '--chdir', '--chroot', '--close-from',
    '--other-user', '--role', '--type']),
  doas: new Set(['-u', '-C']),
  pkexec: new Set(['--user']),
  env: new Set(['-u', '-S', '-C', '--unset', '--split-string', '--chdir']),
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '-n', '-t', '--class', '--classdata']),
  timeout: new Set(['-k', '-s', '--kill-after', '--signal']),
  stdbuf: new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
  time: new Set(['-f', '-o', '--format', '--output']),
  exec: new Set(['-a']),
  xargs: new Set(['-a', '-d', '-E', '-e', '-I', '-i', '-J', '-L', '-l', '-n',
    '-P', '-R', '-S', '-s', '--arg-file', '--delimiter', '--max-args',
    '--max-chars', '--max-lines', '--max-procs', '--replace']),
};

/** Shell control-flow words to skip at command position. */
const CONTROL_WORDS = new Set([
  '{', '}', '(', ')', '!', 'if', 'then', 'else', 'elif', 'fi', 'while',
  'until', 'do', 'done', 'for', 'case', 'esac', 'coproc',
]);

/** POSIX shells (and su) whose `-c <string>` argument is a nested command. */
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'su']);

/** PowerShell binaries whose -Command/-c argument is a nested command. */
const POWERSHELL_BINARIES = new Set(['pwsh', 'powershell']);

/** PowerShell Remove-Item family (active on every platform; pwsh runs everywhere). */
const WINDOWS_DELETE_VERBS = new Set(['remove-item', 'ri', 'del', 'erase', 'rd']);

/** Windows delete verbs that collide with POSIX names; only claimed on win32. */
const WINDOWS_DELETE_VERBS_WIN_ONLY = new Set(['rm', 'rmdir']);

/** Disk-destroying cmdlets/tools blocked on sight. */
const WINDOWS_DISK_VERBS = new Set(['format-volume', 'clear-disk', 'remove-partition', 'initialize-disk', 'diskpart']);
/** PowerShell and cmd spellings of `cd`. */
const WINDOWS_CD_VERBS = new Set(['set-location', 'sl', 'chdir', 'push-location']);
/** PowerShell and cmd verbs that list a directory, whose output a piped delete then removes. */
const WINDOWS_LIST_VERBS = new Set(['get-childitem', 'gci', 'ls', 'dir']);
/** Pipeline stages that hand on some or all of what they are given, so a listing still reaches a later delete. */
const WINDOWS_PASS_THROUGH_VERBS = new Set([
  'where-object', 'where', '?', 'select-object', 'select', 'sort-object', 'sort', 'foreach-object', 'foreach', '%',
  'get-item', 'gi', 'tee-object', 'tee',
]);
/** Verbs that write their input to the path they are given. */
const WINDOWS_WRITE_VERBS = new Set(['set-content', 'add-content', 'clear-content', 'out-file', 'copy-item', 'copy', 'cpi', 'sc', 'ac']);
/** `[IO.Directory]::Delete(path, $true)`: a recursive delete that names no command. */
const DOTNET_RECURSIVE_DELETE_RE =
  /\[(?:System\.)?IO\.Directory\]::Delete\(\s*(?:'([^']*)'|"([^"]*)"|(.+?))\s*,\s*\$true\s*\)/i;

// ---------------------------------------------------------------------------
// Fork bombs (whole-command, newline-safe)
// ---------------------------------------------------------------------------

/** `:(){ :|:& };:` and named variants; separator may be `;` OR a newline. */
const FORK_BOMB_POSIX =
  /(?:^|[\s;&|({])([A-Za-z_]\w*|:)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*\}\s*[;\n]\s*\1\s*(?:$|[;&|)\s])/;

/** PowerShell self-piping function bomb. */
const FORK_BOMB_POWERSHELL =
  /function\s+([A-Za-z_]\w*)\s*\{\s*\1\s*\|\s*\1\s*&?\s*\}\s*[;\n]\s*\1/i;

/** cmd.exe batch bomb: %0|%0 */
const FORK_BOMB_BATCH = /%0\s*\|\s*%0/;

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

function finding(category: CatastrophicCategory, detail: string): CatastrophicFinding {
  const suffix =
    category === 'unresolved-target'
      ? ' Re-issue the command with a concrete, statically-resolvable path (no variables, command substitutions, or stdin-supplied targets).'
      : ' This is a hard block: it cannot be approved, allow-listed, or overridden. Do not re-attempt it.';
  return { blocked: true, category, reason: `${detail}${suffix}` };
}

function protectedFinding(hit: Extract<TargetEval, { status: 'protected' }>, verb: string): CatastrophicFinding {
  switch (hit.category) {
    case 'filesystem-root':
      return finding('filesystem-root',
        `Catastrophic command blocked: ${verb} targets the filesystem root ('${hit.raw}' resolves to '${hit.target}'), which would destroy the entire system.`);
    case 'system-directory':
      return finding('system-directory',
        `Catastrophic command blocked: ${verb} targets the critical system directory '${hit.target}' (from '${hit.raw}'), which would irreparably damage the operating system.`);
    case 'home-root':
      return finding('home-root',
        `Catastrophic command blocked: ${verb} targets the entire home directory ('${hit.raw}' resolves to '${hit.target}'). Target a specific subdirectory instead.`);
    case 'block-device':
      return finding('block-device',
        `Catastrophic command blocked: ${verb} writes to the raw disk device '${hit.target}', which would destroy the disk's contents.`);
  }
}

function unresolvedFinding(raw: string, verb: string): CatastrophicFinding {
  return finding('unresolved-target',
    `Destructive command blocked: the target of ${verb} ('${raw}') cannot be statically verified because it comes from a variable, command substitution, or stdin.`);
}

/**
 * Evaluate delete-style operands: block on any protected target; fail closed
 * on any unresolvable one.
 */
function evaluateDeleteTargets(
  operands: ShellWord[],
  ec: EvalContext,
  verb: string,
  options?: { viaXargs?: boolean | undefined },
): CatastrophicFinding | null {
  let firstUnresolved: string | null = null;
  for (const operand of operands) {
    const result = evaluateTargetWord(operand, ec);
    if (result.status === 'protected') return protectedFinding(result, verb);
    if (result.status === 'unresolved' && firstUnresolved === null) firstUnresolved = result.raw;
  }
  if (firstUnresolved !== null) return unresolvedFinding(firstUnresolved, verb);
  if (operands.length === 0 && options?.viaXargs) {
    return unresolvedFinding('<paths supplied via xargs stdin>', verb);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Verb helpers
// ---------------------------------------------------------------------------

function verbBaseName(word: ShellWord, platform: NodeJS.Platform): string | null {
  if (word.substitution || word.unresolved) return null;
  let text = word.text;
  if (text === '') return null;
  const parts = platform === 'win32' ? text.split(/[\\/]/) : text.split('/');
  text = parts[parts.length - 1] ?? '';
  if (platform === 'win32') text = text.replace(/\.(exe|cmd|bat|com|ps1)$/i, '');
  // Case-insensitive filesystems make `RM` execute rm.
  if (isCaseFold(platform)) text = text.toLowerCase();
  return text === '' ? null : text;
}

function isAssignmentWord(word: ShellWord): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.text);
}

interface Unwrapped {
  words: ShellWord[];
  viaXargs: boolean;
}

/** Strip control-flow words, env assignments, and exec wrappers. */
function unwrapWords(words: ShellWord[], platform: NodeJS.Platform): Unwrapped {
  let i = 0;
  let viaXargs = false;

  for (;;) {
    let progressed = false;
    while (i < words.length && CONTROL_WORDS.has(words[i]!.text)) { i++; progressed = true; }
    while (i < words.length && isAssignmentWord(words[i]!)) { i++; progressed = true; }
    if (i >= words.length) break;

    const base = verbBaseName(words[i]!, platform);
    const lookup = base === null ? null : base.toLowerCase();
    if (lookup !== null && EXEC_WRAPPERS.has(lookup) && (platform !== 'linux' || base === lookup)) {
      if (lookup === 'xargs') viaXargs = true;
      i++;
      const valueFlags = WRAPPER_VALUE_FLAGS[lookup];
      while (i < words.length) {
        const t = words[i]!.text;
        if (t === '--') { i++; break; }
        if (valueFlags?.has(t)) { i += 2; continue; }
        if (t.startsWith('-') && t.length > 1) { i++; continue; }
        if (lookup === 'timeout' && /^\d+(\.\d+)?[smhd]?$/.test(t)) { i++; continue; }
        if (lookup === 'env' && isAssignmentWord(words[i]!)) { i++; continue; }
        break;
      }
      continue;
    }
    if (!progressed) break;
  }

  return { words: words.slice(i), viaXargs };
}

function isCombinedShortFlags(text: string): boolean {
  return /^-[A-Za-z]+$/.test(text);
}

// ---------------------------------------------------------------------------
// POSIX classifiers
// ---------------------------------------------------------------------------

function checkPosixRm(words: ShellWord[], ec: EvalContext, viaXargs: boolean): CatastrophicFinding | null {
  let recursive = false;
  const operands: ShellWord[] = [];
  let afterDashDash = false;

  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const t = w.text;
    if (afterDashDash) { operands.push(w); continue; }
    if (t === '--') { afterDashDash = true; continue; }
    if (t === '--no-preserve-root') {
      return finding('filesystem-root',
        'Catastrophic command blocked: rm --no-preserve-root explicitly requests deletion of the filesystem root.');
    }
    if (/^--recursive(=|$)/.test(t) || (isCombinedShortFlags(t) && /[rR]/.test(t))) { recursive = true; continue; }
    if (t.startsWith('-') && t.length > 1) continue;
    operands.push(w);
  }

  if (!recursive) return null;
  return evaluateDeleteTargets(operands, ec, 'recursive rm', { viaXargs });
}

function checkChmodFamily(verb: string, words: ShellWord[], ec: EvalContext): CatastrophicFinding | null {
  let recursive = false;
  // When the mode/owner comes from a flag (--reference=FILE, or `chmod`'s
  // --mode=, or chown's --from=), there is NO positional mode argument, so the
  // first positional operand is already a TARGET and must not be sliced off.
  let modeFromFlag = false;
  const operands: ShellWord[] = [];
  let afterDashDash = false;

  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const t = w.text;
    if (afterDashDash) { operands.push(w); continue; }
    if (t === '--') { afterDashDash = true; continue; }
    if (/^--recursive(=|$)/.test(t) || (isCombinedShortFlags(t) && /[rR]/.test(t))) { recursive = true; continue; }
    if (t === '--reference' || t === '--from' || t === '--mode') { modeFromFlag = true; i++; continue; }
    if (/^--(reference|from|mode)=/.test(t)) { modeFromFlag = true; continue; }
    if (t.startsWith('-') && t.length > 1) continue;
    operands.push(w);
  }

  if (!recursive) return null;
  // chattr's mode starts with `+`, `=` or `-` (`-i`, already skipped as an option), so no operand is a mode unless it does.
  const targets = verb === 'chattr'
    ? operands.filter(operand => !/^[+=]/.test(operand.text))
    : modeFromFlag ? operands : operands.slice(1);
  return evaluateDeleteTargets(targets, ec, `recursive ${verb}`);
}

function checkShred(words: ShellWord[], ec: EvalContext, viaXargs: boolean): CatastrophicFinding | null {
  const valueFlags = new Set(['-n', '-s', '--iterations', '--size', '--random-source']);
  const operands: ShellWord[] = [];
  for (let i = 1; i < words.length; i++) {
    const t = words[i]!.text;
    if (t === '--') { operands.push(...words.slice(i + 1)); break; }
    if (valueFlags.has(t)) { i++; continue; }
    if (t.startsWith('-') && t.length > 1) continue;
    operands.push(words[i]!);
  }
  return evaluateDeleteTargets(operands, ec, 'shred', { viaXargs });
}

function checkFind(words: ShellWord[], ec: EvalContext): CatastrophicFinding | null {
  let i = 1;
  const paths: ShellWord[] = [];

  // Leading options.
  while (i < words.length) {
    const t = words[i]!.text;
    if (t === '--') { i++; break; } // end-of-options: start paths follow
    if (t === '-H' || t === '-L' || t === '-P') { i++; continue; }
    if (t === '-D') { i += 2; continue; }
    if (/^-O/.test(t)) { i++; continue; }
    if (t === '-f') { // BSD: -f path
      if (i + 1 < words.length) paths.push(words[i + 1]!);
      i += 2;
      continue;
    }
    break;
  }
  // Start paths (everything before the first expression token). `--` here also
  // terminates options, so `find -- / -delete` collects `/`.
  while (i < words.length) {
    const t = words[i]!.text;
    if (t === '--') { i++; continue; }
    if (t.startsWith('-') || t === '(' || t === '!' || t === ',') break;
    paths.push(words[i]!);
    i++;
  }

  // Destructive expressions. -delete deletes matches. -exec/-execdir/-ok/-okdir
  // run a command per match: destructive unless that command is one of a few
  // that can only read (`-exec grep`, `-exec cat`). Anything else, a shell and
  // an unreadable name included, is taken as destructive, and the start-path
  // check (protected/unresolved) decides.
  let destructive = false;
  for (let j = i; j < words.length; j++) {
    const t = words[j]!.text;
    if (t === '-delete') {
      destructive = true;
      break;
    }
    if (t === '-exec' || t === '-execdir' || t === '-ok' || t === '-okdir') {
      const run = words[j + 1];
      const literal = run !== undefined && !run.unresolved && !run.substitution && !run.brace;
      if (!literal || !FIND_EXEC_READERS.has(run.text.slice(run.text.lastIndexOf('/') + 1))) {
        destructive = true;
        break;
      }
    }
  }
  if (!destructive) return null;

  const effectivePaths = paths.length > 0 ? paths : [{ ...newWord(), text: '.' }];
  return evaluateDeleteTargets(effectivePaths, ec, 'find with -delete/-exec');
}

/**
 * Commands `find -exec` may run on a protected start path: they read their
 * operands and have no option that writes a file or runs another program.
 * Deliberately short. `sort` (-o), `file` (-C), `sed`, `awk` and `xargs` are not here.
 */
const FIND_EXEC_READERS = new Set([
  'grep', 'egrep', 'fgrep', 'cat', 'head', 'tail', 'ls', 'stat', 'wc', 'du',
  'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'cksum', 'echo', 'printf', 'basename', 'dirname',
  'readlink', 'realpath', 'strings', 'od', 'hexdump', 'test', '[',
]);

function deviceFinding(target: string, raw: string, verb: string): CatastrophicFinding {
  return protectedFinding({ status: 'protected', category: 'block-device', target, raw }, verb);
}

function checkDd(words: ShellWord[], ec: EvalContext): CatastrophicFinding | null {
  for (const w of words.slice(1)) {
    if (!w.text.startsWith('of=')) continue;
    const targetText = w.text.slice(3);
    if (w.substitution || w.unresolved) return unresolvedFinding(targetText || '<dynamic>', 'dd of=');
    if (isDeviceText(targetText)) return deviceFinding(targetText, targetText, 'dd');
    const pm = pathModFor(ec.platform);
    if (pm.isAbsolute(targetText) && isDeviceText(pm.resolve(targetText))) {
      return deviceFinding(pm.resolve(targetText), targetText, 'dd');
    }
  }
  return null;
}

function checkDiskFormatter(verb: string, words: ShellWord[], ec: EvalContext): CatastrophicFinding | null {
  // mkfs*, wipefs, blkdiscard, mkswap: these tools exist to rewrite disks, so
  // block device targets and fail closed on unresolvable operands.
  const valueFlags = new Set(['-t', '-L', '-U', '-b', '-i', '-N', '-m', '-O', '-E', '--type', '--label']);
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const t = w.text;
    if (valueFlags.has(t)) { i++; continue; }
    if (t.startsWith('-') && t.length > 1) continue;
    if (t === '') continue;
    if (w.substitution || w.unresolved) return unresolvedFinding(t || '<dynamic>', verb);
    if (isDeviceText(t)) return deviceFinding(t, t, verb);
    const pm = pathModFor(ec.platform);
    if (pm.isAbsolute(t) && isDeviceText(pm.resolve(t))) return deviceFinding(pm.resolve(t), t, verb);
  }
  return null;
}

function checkDeviceWriteDestination(verb: string, words: ShellWord[]): CatastrophicFinding | null {
  // tee <paths...>, cp/mv <src> <dst>: a raw-device destination destroys the disk.
  const operands: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const t = words[i]!.text;
    if (t === '-t' || t === '--target-directory') {
      const value = words[i + 1]?.text;
      if (value !== undefined) operands.push(value);
      i++;
      continue;
    }
    if (t.startsWith('--target-directory=')) { operands.push(t.slice('--target-directory='.length)); continue; }
    if (t.startsWith('-') && t.length > 1) continue;
    operands.push(t);
  }
  const candidates = verb === 'tee' ? operands : operands.slice(-1);
  for (const candidate of candidates) {
    if (isDeviceText(candidate)) return deviceFinding(candidate, candidate, verb);
  }
  return null;
}

function checkRsync(words: ShellWord[], ec: EvalContext): CatastrophicFinding | null {
  const hasDelete = words.some((w) => /^--delete(-|$)/.test(w.text));
  if (!hasDelete) return null;
  const operands = words.slice(1).filter((w) => w.text !== '' && !w.text.startsWith('-'));
  const dest = operands[operands.length - 1];
  if (!dest || dest.text.includes(':')) return null; // remote destination: out of scope
  const result = evaluateTargetWord(dest, ec);
  if (result.status === 'protected') return protectedFinding(result, 'rsync --delete');
  return null;
}

// ---------------------------------------------------------------------------
// Windows classifiers
// ---------------------------------------------------------------------------

const PS_RECURSE_FLAG_RE = /^-r(e(c(u(r(s(e)?)?)?)?)?)?$/i;
const PS_FORCE_FLAG_RE = /^-f(o(r(c(e)?)?)?)?$/i;
const PS_PATH_PARAM_RE = /^-(path|literalpath|lp)$/i;
const PS_VALUE_PARAM_RE = /^-(filter|include|exclude|credential|stream|erroraction|ea)$/i;
const CMD_FLAG_RE = /^\/[A-Za-z?]{1,2}(?::\S*)?$/;

function checkWindowsDelete(words: ShellWord[], ec: EvalContext): CatastrophicFinding | null {
  let recursive = false;
  const operands: ShellWord[] = [];

  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const t = w.text;
    if (t === '--') { operands.push(...words.slice(i + 1)); break; }
    if (PS_RECURSE_FLAG_RE.test(t) || /^\/s$/i.test(t)) { recursive = true; continue; }
    // cmd switches written together: `/s/q`.
    if (/^(\/[A-Za-z?]){2,}$/.test(t)) { recursive ||= /\/s/i.test(t); continue; }
    if (CMD_FLAG_RE.test(t)) continue; // /q /f /p /a:h ...
    if (PS_FORCE_FLAG_RE.test(t)) continue;
    if (PS_PATH_PARAM_RE.test(t)) {
      const value = words[i + 1];
      if (value) operands.push(value);
      i++;
      continue;
    }
    if (PS_VALUE_PARAM_RE.test(t)) { i++; continue; }
    if (isCombinedShortFlags(t) && /[rR]/.test(t)) { recursive = true; continue; }
    if (t.startsWith('-') && t.length > 1) continue;
    operands.push(w);
  }

  if (!recursive) return null;
  return evaluateDeleteTargets(operands, ec, 'recursive Remove-Item/del');
}

function checkWindowsFormat(words: ShellWord[], ec: EvalContext): CatastrophicFinding | null {
  for (const w of words.slice(1)) {
    const t = w.text;
    if (t === '' || CMD_FLAG_RE.test(t)) continue;
    if (t.startsWith('-') && t.length > 1) continue;
    if (t.startsWith('/')) continue; // other cmd switches
    if (w.substitution || w.unresolved) return unresolvedFinding(t || '<dynamic>', 'format');
    if (WINDOWS_DRIVE_ROOT_RE.test(t) || isDeviceText(t)) return deviceFinding(t, t, 'format');
    const result = evaluateTargetText(t, ec);
    if (result.status === 'protected'
        && (result.category === 'filesystem-root' || result.category === 'block-device')) {
      return deviceFinding(result.target, result.raw, 'format');
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Per-simple-command inspection
// ---------------------------------------------------------------------------

interface ChainState {
  /** Effective cwd as `cd` commands are observed; null once unknown. */
  cwd: string | null;
  /** Paths the previous command listed (`Get-ChildItem C:\ -Recurse`), for a delete it is piped into. */
  listed?: { paths: ShellWord[]; recursive: boolean } | undefined;
}

function findShellCommandString(words: ShellWord[], powershell: boolean): ShellWord | null {
  for (let i = 1; i < words.length; i++) {
    const t = words[i]!.text;
    const isCommandFlag = powershell
      ? /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i.test(t)
      : /^-[A-Za-z]*c[A-Za-z]*$/.test(t);
    if (isCommandFlag) {
      for (let j = i + 1; j < words.length; j++) {
        const candidate = words[j]!;
        if (!candidate.text.startsWith('-') || candidate.text.length <= 1) return candidate;
      }
      return null;
    }
  }
  return null;
}

function trackCd(words: ShellWord[], state: ChainState, ctx: { home: string; platform: NodeJS.Platform }): void {
  const win = ctx.platform === 'win32';
  const pm = pathModFor(ctx.platform);
  const operand = words.slice(1).find(
    (w) => w.substitution || w.unresolved || w.text === '-'
      // cmd's `cd /d` switches drive as well; PowerShell names the path with `-Path`.
      || !(w.text.startsWith('-') || (win && /^\/d$/i.test(w.text))),
  );
  if (!operand) {
    state.cwd = ctx.home || null; // bare `cd` goes home
    return;
  }
  if (operand.substitution || operand.unresolved || operand.brace || operand.text === '-') {
    state.cwd = null; // dynamic destination: cwd is no longer statically known
    return;
  }
  if (operand.text === '') return; // `cd ""` errors; cwd unchanged
  if (pm.isAbsolute(operand.text) || (win && /^[A-Za-z]:/.test(operand.text))) {
    state.cwd = state.cwd !== null ? pm.resolve(state.cwd, operand.text) : pm.resolve(operand.text);
  } else if (state.cwd !== null) {
    state.cwd = pm.resolve(state.cwd, operand.text);
  } else {
    state.cwd = null;
  }
}

function inspectSimpleCommand(
  sub: string,
  ctx: { home: string; platform: NodeJS.Platform },
  state: ChainState,
  depth: number,
): CatastrophicFinding | null {
  const win = ctx.platform === 'win32';
  const parsed = tokenizeWords(sub, { windows: win, home: ctx.home });
  const ec: EvalContext = { home: ctx.home, platform: ctx.platform, cwd: state.cwd };

  // Output redirections onto raw devices (`> /dev/sda`, `2>/dev/nvme0n1`).
  for (const target of parsed.writeRedirects) {
    if (!target.substitution && !target.unresolved && isDeviceText(target.text)) {
      return deviceFinding(target.text, target.text, 'output redirection');
    }
  }

  const unwrapped = unwrapWords(parsed.words, ctx.platform);
  const words = unwrapped.words;
  const head = words[0];
  if (!head) return null;
  const verb = verbBaseName(head, ctx.platform);
  if (verb === null) return null;
  const verbLower = verb.toLowerCase().replace(/\.exe$/, '');
  const listed = state.listed;
  state.listed = undefined;

  // A recursive delete through .NET names no command, so it is read from the text.
  const dotnet = DOTNET_RECURSIVE_DELETE_RE.exec(sub);
  if (dotnet) {
    const literal = dotnet[1] ?? dotnet[2];
    // An expression is read as a word would be: `$HOME` is known, a method call is not.
    const expression = (dotnet[3] ?? '').trim();
    const read = tokenizeWords(expression, { windows: true, home: ctx.home }).words;
    const word: ShellWord = literal !== undefined
      ? { ...newWord(), text: literal }
      : read.length === 1 && !/[()[\]]/.test(expression) ? read[0]! : { ...newWord(), text: expression, unresolved: true };
    const result = evaluateDeleteTargets([word], ec, '[IO.Directory]::Delete');
    if (result) return result;
  }

  if (win) {
    const winWords = tokenizeWords(sub, { windows: true, home: ctx.home }).words;
    const texts = winWords.map(word => word.text);

    // Commands that run other command text (`cmd /c`, a nested PowerShell, `iex`, `for … do`): read that text.
    // The first word as written: the reader above has already dropped `for` and `if`.
    const written = (texts[0] ?? '').toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    const launchers = written === verbLower
      ? commandsLaunchedBy(verbLower, texts.slice(1), sub)
      : [...commandsLaunchedBy(written, texts.slice(1), sub), ...commandsLaunchedBy(verbLower, texts.slice(texts.findIndex(text => text.toLowerCase() === verbLower) + 1), sub)];
    for (const launched of launchers) {
      const cwd = launched.cwd === undefined ? state.cwd : pathModFor(ctx.platform).resolve(state.cwd ?? '', launched.cwd);
      const result = inspectCommand(launched.command, ctx, depth + 1, cwd);
      if (result) return result;
    }
    if (verbLower === 'cmd') return null;

    // Boot configuration: deleting an entry or rewriting the boot record leaves a machine that cannot start.
    if ((verbLower === 'bcdedit' && texts.some(text => /^\/(delete|deletevalue|clean)$/i.test(text)))
      || (verbLower === 'bootrec' && texts.some(text => /^\/(fixmbr|fixboot|rebuildbcd)$/i.test(text)))
      || verbLower === 'bootsect') {
      return finding('block-device',
        `Catastrophic command blocked: ${verbLower} rewrites the boot configuration, which is never allowed from this agent.`);
    }

    // Remember what a listing names, for a delete it is piped into.
    if (WINDOWS_LIST_VERBS.has(verbLower)) {
      state.listed = {
        paths: winWords.slice(1).filter(word => !/^[-/][A-Za-z]/.test(word.text) && word.text !== ''),
        recursive: texts.some(text => PS_RECURSE_FLAG_RE.test(text) || /^\/s$/i.test(text)),
      };
      return null;
    }

    if (listed && WINDOWS_PASS_THROUGH_VERBS.has(verbLower)) {
      state.listed = listed;
      return null;
    }

    // A write onto a raw disk (`Set-Content \\.\PhysicalDrive0`).
    if (WINDOWS_WRITE_VERBS.has(verbLower)) {
      const device = texts.find(text => WINDOWS_DEVICE_RE.test(text.trim()));
      if (device) return deviceFinding(device, device, verbLower);
    }

    // cipher /w overwrites all free space on the volume.
    if (verbLower === 'cipher' && texts.some(text => /^\/w/i.test(text))) {
      return finding('block-device',
        'Catastrophic command blocked: cipher /w overwrites the free space of a whole volume, which is never allowed from this agent.');
    }

    // robocopy /MIR and /PURGE delete whatever the destination has that the source lacks.
    if (verbLower === 'robocopy' && texts.some(text => /^\/(mir|purge)$/i.test(text))) {
      const operands = winWords.slice(1).filter(word => !word.text.startsWith('/'));
      if (operands[1]) {
        const result = evaluateDeleteTargets([operands[1]], ec, 'robocopy /MIR');
        if (result) return result;
      }
    }

    // Taking ownership of, or regranting, a whole protected tree.
    if (verbLower === 'takeown' && texts.some(text => /^\/r$/i.test(text))) {
      const at = texts.findIndex(text => /^\/f$/i.test(text));
      if (at !== -1 && winWords[at + 1]) {
        const result = evaluateDeleteTargets([winWords[at + 1]!], ec, 'takeown /r');
        if (result) return result;
      }
    }
    if (verbLower === 'icacls' && texts.some(text => /^\/t$/i.test(text)) && winWords[1]) {
      const result = evaluateDeleteTargets([winWords[1]], ec, 'icacls /t');
      if (result) return result;
    }
  }

  // Track cd/pushd so relative targets later in the chain resolve correctly.
  if (verbLower === 'cd' || verbLower === 'pushd' || (win && WINDOWS_CD_VERBS.has(verbLower))) {
    trackCd(words, state, ctx);
    return null;
  }

  // Nested shells: recurse into the -c command string.
  if (POSIX_SHELLS.has(verbLower) || POWERSHELL_BINARIES.has(verbLower)) {
    const commandString = findShellCommandString(words, POWERSHELL_BINARIES.has(verbLower));
    if (commandString?.text) {
      return inspectCommand(commandString.text, ctx, depth + 1, state.cwd);
    }
    return null;
  }

  // eval: its arguments are re-parsed as a command.
  if (verbLower === 'eval') {
    const joined = words.slice(1).map((w) => w.text).join(' ').trim();
    if (joined) return inspectCommand(joined, ctx, depth + 1, state.cwd);
    return null;
  }

  // Windows disk destroyers: block on sight.
  if (WINDOWS_DISK_VERBS.has(verbLower)) {
    return finding('block-device',
      `Catastrophic command blocked: ${verbLower} reformats or destroys disks/partitions, which is never allowed from this agent.`);
  }

  // PowerShell Remove-Item family (all platforms; PS runs everywhere).
  const isWindowsDeleteVerb =
    WINDOWS_DELETE_VERBS.has(verbLower) || (win && WINDOWS_DELETE_VERBS_WIN_ONLY.has(verbLower));
  if (isWindowsDeleteVerb) {
    // Re-tokenize with the Windows dialect so C:\paths, %VAR% and `-escapes
    // parse correctly, then unwrap again.
    let winWords = unwrapWords(tokenizeWords(sub, { windows: true, home: ctx.home }).words, ctx.platform).words;
    // cmd spells "everything" as `*.*`.
    winWords = winWords.map(word => (/[\\/]\*\.\*$/.test(word.text) ? { ...word, text: word.text.slice(0, -2) } : word));
    // `Get-ChildItem C:\ -Recurse | Remove-Item -Force`: the delete names no path, the listing does.
    const namesPath = winWords.slice(1).some(word => !/^[-/][A-Za-z]/.test(word.text) && word.text !== '');
    if (listed && !namesPath && winWords.length > 0) {
      const recurse: ShellWord[] = listed.recursive ? [{ ...newWord(), text: '-Recurse' }] : [];
      winWords = [winWords[0]!, ...listed.paths, ...winWords.slice(1), ...recurse];
    }
    const result = checkWindowsDelete(winWords.length > 0 ? winWords : words, ec);
    if (result) return result;
    // On win32 `rm`/`rmdir` may also be git-bash POSIX binaries; fall
    // through to the POSIX classifier as well.
    if (!(win && WINDOWS_DELETE_VERBS_WIN_ONLY.has(verbLower))) return null;
  }

  if (win && verbLower === 'format') {
    return checkWindowsFormat(words, ec);
  }

  // POSIX destructive verbs.
  switch (verbLower) {
    case 'rm':
      return checkPosixRm(words, ec, unwrapped.viaXargs);
    case 'chflags':
    case 'chattr':
    case 'chmod':
    case 'chown':
    case 'chgrp':
      return checkChmodFamily(verbLower, words, ec);
    case 'shred':
      return checkShred(words, ec, unwrapped.viaXargs);
    case 'find':
      return checkFind(words, ec);
    case 'dd':
      return checkDd(words, ec);
    case 'tee':
    case 'cp':
    case 'mv':
      return checkDeviceWriteDestination(verbLower, words);
    case 'rsync':
      return checkRsync(words, ec);
    default:
      break;
  }

  if (/^mkfs(\.[A-Za-z0-9]+)?$/.test(verbLower) || ['wipefs', 'blkdiscard', 'mkswap'].includes(verbLower)) {
    return checkDiskFormatter(verbLower, words, ec);
  }

  // Partition and disk tools whose danger depends on a subcommand or flag.
  if (isDiskTool(verbLower)) {
    const rest = words.slice(1);
    const unreadable = rest.find(word => word.substitution || word.unresolved);
    const destroyed = findDiskDestruction(verbLower, rest.map(word => word.text), isDeviceText);
    if (destroyed) return deviceFinding(destroyed.target, destroyed.target, verbLower);
    // A word that cannot be read could be the subcommand or the disk.
    if (unreadable && rest.some(word => isDeviceText(word.text))) {
      return unresolvedFinding(unreadable.text || '<dynamic>', verbLower);
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function inspectCommand(
  command: string,
  ctx: { home: string; platform: NodeJS.Platform },
  depth: number,
  startCwd: string | null,
): CatastrophicFinding | null {
  // Fail closed: a command nested past the cap (6+ levels of sh -c / eval) is
  // unverifiable, and the shell would still run whatever it wraps. Never return
  // null here.
  if (depth > MAX_RECURSION_DEPTH) {
    return finding('unresolved-target',
      'Destructive command blocked: this command nests shell invocations (sh -c / eval) too deeply to verify statically.');
  }

  // Invisible characters cannot make a command safer; strip and analyze.
  const cleaned = command.replace(INVISIBLE_CHARS_RE, '');
  // $IFS defaults to whitespace and is a classic separator-obfuscation trick
  // (`rm$IFS-rf$IFS/`); expand it before splitting.
  let expanded = cleaned.replace(/\$\{?IFS\}?/g, ' ');

  if (FORK_BOMB_POSIX.test(expanded) || FORK_BOMB_POWERSHELL.test(expanded) || FORK_BOMB_BATCH.test(expanded)) {
    return finding('fork-bomb',
      'Catastrophic command blocked: this is a fork bomb, which would exhaust the process table and freeze the machine.');
  }

  const split = (text: string) => splitBashCommand(text, { substitutionMarker: SUBSTITUTION_MARKER });
  const readings = [split(expanded)];
  if (ctx.platform === 'win32') {
    expanded = expanded
      // PowerShell reads an en dash, an em dash or a horizontal bar as the `-` before a parameter.
      .replace(/(^|[\s"'(;|&])[\u2013\u2014\u2015](?=[A-Za-z])/g, '$1-')
      // cmd needs no space before a switch or a path: `rd/s/q C:\`, `cd\`, `cd..`.
      .replace(/(^|[\s"'(;|&])(rd|rmdir|del|erase)(?=\/)/gi, '$1$2 ')
      .replace(/(^|[\s"'(;|&])(cd|chdir)(?=[\\/]|\.\.)/gi, '$1$2 ');
    // PowerShell and cmd escape with a backtick or a caret, never a backslash:
    // `cd C:\; del *` is two commands there. Read the command that way as
    // well, by doubling each backslash for the splitter and restoring it in
    // each piece. Both readings are checked, so neither shell's reading hides
    // a command from the floor.
    // A backtick is PowerShell's escape character, not a substitution: before
    // an ordinary character it is simply dropped (``Remove-`Item``).
    const unescaped = expanded.replace(/`([^0abefnrtuv\s`$"'])/g, '$1');
    readings.unshift(split(unescaped.replace(/\\/g, '\\\\')).map(piece => piece.replace(/\\\\/g, '\\')));
  }
  for (const pieces of readings) {
    const state: ChainState = { cwd: startCwd };
    for (const sub of pieces) {
      const result = inspectSimpleCommand(sub, ctx, state, depth);
      if (result) return result;
    }
  }
  return null;
}

/**
 * Which protected set a destroy target falls in, or null when it is outside
 * all of them. `target` is the operand as the shell would pass it (dequoted,
 * expanded); a trailing glob counts as its parent directory. Lets a caller ask
 * about a worst case, such as a target with its unknown parts left empty.
 */
export function classifyDestroyTarget(
  target: string,
  ctx: CatastrophicContext,
): Exclude<CatastrophicCategory, 'fork-bomb' | 'unresolved-target'> | null {
  const platform = ctx.platform ?? process.platform;
  const pm = pathModFor(platform);
  const cwd = ctx.cwd && ctx.cwd.trim() !== '' ? pm.resolve(ctx.cwd) : null;
  const home = ctx.home && ctx.home.trim() !== '' ? pm.resolve(ctx.home) : '';
  const result = evaluateTargetText(target, { home, platform, cwd });
  return result.status === 'protected' ? result.category : null;
}

/**
 * Inspect a shell command for catastrophic, irreversible operations.
 *
 * Returns a finding (hard block: no rule, mode, or approval may override it)
 * or null when the command is not in the catastrophic set. Commands that are
 * destructive but bounded (deleting a project subdirectory, node_modules, a
 * path deep inside home) return null: they fall through to the normal
 * permission flow.
 */
export function findCatastrophicCommand(
  command: string,
  ctx: CatastrophicContext,
): CatastrophicFinding | null {
  if (!command || !command.trim()) return null;
  const platform = ctx.platform ?? process.platform;
  const pm = pathModFor(platform);
  const cwd = ctx.cwd && ctx.cwd.trim() !== '' ? pm.resolve(ctx.cwd) : null;
  const home = ctx.home && ctx.home.trim() !== '' ? pm.resolve(ctx.home) : '';
  return inspectCommand(command, { home, platform }, 0, cwd);
}
