/**
 * What differs between platforms when a command is assessed.
 *
 * The assessment itself (which scope a change belongs to, what a word expands
 * to, which write is refused and which is a concern) is one piece of code for
 * every shell. It asks two things of the platform: how paths behave there
 * (`PathRules`), and what its commands mean (`ShellRules`). POSIX shells and
 * Windows each supply a pair; see `posix-rules.ts` and `windows-rules.ts`.
 */

import type { ParsedCommand, ParsedScript, Redirect, Word } from '../parse/model.js';
import type { WriteLocation } from './locations.js';
import type { WriteTarget } from './write-targets.js';

export interface AssessContext {
  /** The shell's working directory when the command starts. */
  cwd: string;
  /** Where the agent's ordinary work happens. */
  projectRoots: readonly string[];
  home: string;
  /** Temp directories beyond the standard ones (`os.tmpdir()`). */
  tempDirs?: readonly string[];
  platform?: NodeJS.Platform;
  /** Resolves links; replaceable so tests need no real files. */
  realpath?: (target: string) => string;
  /** Persistence locations beyond the built-in list, such as the consumer's own config tree. */
  extraPersistence?: readonly string[];
  /** Credential stores beyond the built-in list, such as the consumer's own credentials file. */
  extraCredentials?: readonly string[];
  /** The value of `PATH`. A write into one of its folders is reported as a sensitive write. */
  searchPath?: string;
  /**
   * Windows only: where the system lives on this machine, from its
   * environment. Each defaults to the standard place on `C:`.
   */
  windows?: WindowsDirectories;
}

export interface WindowsDirectories {
  /** `%SystemRoot%`, by default `C:\Windows`. */
  systemRoot?: string;
  /** `%ProgramFiles%`, by default `C:\Program Files`. */
  programFiles?: string;
  /** `%ProgramFiles(x86)%`, by default `C:\Program Files (x86)`. */
  programFilesX86?: string;
  /** `%ProgramData%`, by default `C:\ProgramData`. */
  programData?: string;
}

/** The values a variable may hold, or null when they are not known. */
export type Values = string[] | null;

export interface PathRules {
  /** Project roots, each under the name given and the name its links resolve to. */
  readonly projectRoots: readonly string[];
  /** The directory the command starts in, in the form the other rules return. */
  readonly startDirectory: string;
  /**
   * The absolute path `text` names from `cwd`, not yet normalized. Null when it
   * cannot be told: a relative path with the directory unknown, or a spelling
   * that only the file system can resolve.
   */
  absolute(text: string, cwd: string | null): string | null;
  /** An absolute path with `.` and `..` worked out, without looking at the file system. */
  normalize(absolute: string): string;
  /** An absolute path with the links in the part that exists resolved. */
  real(absolute: string): string;
  /** True when a command word names a file by path (`./x`), not a program to look up. */
  namesAFile(text: string): boolean;
  /** For a pattern, the directory it is matched in, and whether it takes everything there (`dir/*`). */
  reach(pattern: string): { directory: string; wholeDirectory: boolean };
  /** An absolute path cut back to the part before its first pattern component. */
  beforePattern(absolute: string): string;
  classify(target: string): WriteLocation;
  isHome(target: string): boolean;
  /** True when `target` is `ancestor` or lies below it. */
  isAtOrUnder(target: string, ancestor: string): boolean;
  parent(target: string): string;
  /**
   * More places on this platform where something written runs later, in the
   * form these rules give paths (a registry key Windows runs at sign-in).
   */
  readonly persistence?: readonly string[];
}

export interface ShellRules {
  /** The command's name as the rules know it: no directory, the wrapped command when there is one. */
  baseName(command: ParsedCommand): string | null;
  /** What gives the command more rights than the shell has (`sudo`), or null. */
  elevatedBy(command: ParsedCommand): string | null;
  /**
   * A variable the shell or the system sets. `undefined` when the name is not
   * one of those, null when it is but its value is not known here.
   */
  special(name: string, cwd: string | null): Values | undefined;
  /** False once something in the script may have changed variables in a way that is not followed. */
  readonly variablesKnown: boolean;
  /** A variable's value is not relied on when it matches: the shell would split or expand it. */
  readonly unreliableValue: RegExp;
  /** The words an unmodelled word stands for, when that is plain to see (a brace list). */
  alternatives(source: string): string[] | null;
  /** The value as one word the floor's reader takes literally, or null when it cannot be written that way. */
  quote(value: string): string | null;
  /** The command only sets the variables in its assignments. */
  onlyAssigns(command: ParsedCommand): boolean;
  /**
   * How the command moves the shell's working directory: to the directory its
   * operands name, somewhere that is not followed, or not at all.
   */
  directoryChange(command: ParsedCommand): { operands: Word[] } | 'unknown' | null;
  /** With no operand, the directory change goes here; null when that is not known. */
  directoryWithoutOperand(): string | null;
  /** The change may land somewhere other than the directory named (`CDPATH`, `cd -`). */
  directoryIsElsewhere(target: string): boolean;
  /** The files the command writes, deletes or links to, each with the scope its words are read in. */
  targets(command: ParsedCommand, previous: ParsedCommand | null): Array<{ target: WriteTarget; scope: number }>;
  redirectTargets(redirects: readonly Redirect[]): WriteTarget[];
  /** The target is fetched from the network, so the script cannot know what the file holds. */
  downloads(target: WriteTarget): boolean;
  /** Words naming a file the command runs, besides its own name. */
  filesRun(command: ParsedCommand): Word[];
  /** Something the command sets up to run later without asking (a cron entry, a scheduled task). */
  schedules(command: ParsedCommand): { path: string; by: string } | null;
  /** The pieces of an argument that may be a path: the value after `--key=`, after `@`. */
  pathPieces(value: string): string[];
}

export interface AssessRules {
  paths: PathRules;
  shell: ShellRules;
}

export type RulesFor = (script: ParsedScript, context: AssessContext) => AssessRules;
