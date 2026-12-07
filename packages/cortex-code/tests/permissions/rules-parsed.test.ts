/**
 * Bash rules are matched against the commands Cortex's parser lists, so a
 * rule sees the commands inside a substitution, a loop, `bash -c` and behind
 * a wrapper. Every command here is a string handed to the matcher. Nothing
 * is run.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PermissionRuleManager } from '../../src/permissions/rules.js';

let tmpDir: string;
let projectDir: string;
let manager: PermissionRuleManager;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-rules-parsed-'));
  projectDir = path.join(tmpDir, 'project');
  fs.mkdirSync(projectDir);
  manager = new PermissionRuleManager(projectDir, { configDir: path.join(tmpDir, 'config') });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const match = (command: string) => manager.matchRule('Bash', { command });

describe('Bash deny rules reach every command in the script', () => {
  beforeEach(async () => {
    await manager.addRule('session', 'deny', 'Bash', 'rm *');
    // Everything else is allowed, so only the deny rule can produce a deny.
    await manager.addRule('session', 'allow', 'Bash', '');
  });

  it('precondition: the rule denies the plain command and nothing unrelated', async () => {
    expect(await match('rm notes.txt')).toBe('deny');
    expect(await match('ls')).toBe('allow');
    expect(await match('echo rm notes.txt')).toBe('allow');
  });

  it.each([
    ['behind a wrapper', 'sudo rm notes.txt'],
    ['behind two wrappers', 'sudo -u someone timeout 5 rm notes.txt'],
    ['behind env with assignments', 'env A=1 rm notes.txt'],
    ['after an assignment', 'FOO=1 rm notes.txt'],
    ['in text handed to another shell', "bash -c 'rm notes.txt'"],
    ['in eval', "eval 'rm notes.txt'"],
    ['in a heredoc on a shell', 'sh <<EOF\nrm notes.txt\nEOF'],
    ['in a command substitution', 'echo "$(rm notes.txt)"'],
    ['in backticks', 'echo `rm notes.txt`'],
    ['in a process substitution', 'cat <(rm notes.txt)'],
    ['in a loop body', 'for f in a b; do rm "$f"; done'],
    ['in a branch', 'if true; then rm notes.txt; fi'],
    ['in a subshell', '( cd sub && rm notes.txt )'],
    ['in a function body', 'clean() { rm notes.txt; }; clean'],
    ['as a later pipeline stage', 'ls | xargs rm -f'],
    ['with a redirect', 'rm notes.txt > /dev/null 2>&1'],
  ])('denies it %s', async (_where, command) => {
    expect(await match(command)).toBe('deny');
  });

  it('still denies when the script cannot be read in full', async () => {
    expect(await match('rm notes.txt; echo "unterminated')).toBe('deny');
  });
});

describe('Bash allow rules need every command in the script', () => {
  beforeEach(async () => {
    await manager.addRule('session', 'allow', 'Bash', 'git status *');
    await manager.addRule('session', 'allow', 'Bash', 'npm test');
  });

  it('precondition: the rules allow the plain commands', async () => {
    expect(await match('git status --short')).toBe('allow');
    expect(await match('npm test')).toBe('allow');
    expect(await match('git status && npm test')).toBe('allow');
  });

  it('does not allow when one command has no rule', async () => {
    expect(await match('git status && git push')).toBeNull();
    expect(await match('git status | tee out.log')).toBeNull();
  });

  it('does not allow a command whose argument runs another command', async () => {
    expect(await match('git status "$(git push)"')).toBeNull();
    expect(await match('git status `git push`')).toBeNull();
  });

  it('does not let a rule for the inner command cover the shell that runs it, or the reverse', async () => {
    expect(await match("bash -c 'git status'")).toBeNull();
    await manager.addRule('session', 'allow', 'Bash', 'bash -c *');
    // Now both the shell and what it runs are allowed.
    expect(await match("bash -c 'git status'")).toBe('allow');
    // A rule for the shell alone does not cover what the shell runs.
    expect(await match("bash -c 'git push'")).toBeNull();
  });

  it('does not allow a loop or a function around an allowed command unless everything in it is allowed', async () => {
    expect(await match('for d in a b; do git status "$d"; done')).toBe('allow');
    expect(await match('for d in a b; do git status "$d"; git push; done')).toBeNull();
    expect(await match('st() { git status; }; st')).toBeNull();
  });

  it('never allows a script it could not read in full', async () => {
    expect(await match('git status "unterminated')).toBeNull();
    expect(await match('git status; eval "$SCRIPT"')).toBeNull();
  });

  it('does not allow an empty script', async () => {
    expect(await match('')).toBeNull();
    expect(await match('# only a comment')).toBeNull();
  });

  it('an exact rule does not cover the same command redirected into a file', async () => {
    expect(await match('npm test > src/index.ts')).toBeNull();
    expect(await match('{ npm test; } > src/index.ts')).toBeNull();
    // Discarding output is not a write to a file.
    expect(await match('npm test > /dev/null 2>&1')).toBe('allow');
  });

  it('a prefix rule still covers the command redirected into a file', async () => {
    expect(await match('git status --short > status.txt')).toBe('allow');
  });

  it('strips only safe variables in front of an allowed command', async () => {
    expect(await match('NODE_ENV=test npm test')).toBe('allow');
    expect(await match('PATH=/somewhere/else npm test')).toBeNull();
    expect(await match('PATH=/somewhere/else; npm test')).toBeNull();
  });
});

describe('Bash rules where the parser has no list', () => {
  beforeEach(async () => {
    manager = new PermissionRuleManager(projectDir, {
      configDir: path.join(tmpDir, 'config'),
      listCommands: async () => null,
    });
    await manager.addRule('session', 'allow', 'Bash', 'git status *');
    await manager.addRule('session', 'deny', 'Bash', 'git push *');
  });

  it('decides on the text split, as before', async () => {
    expect(await match('git status --short')).toBe('allow');
    expect(await match('git status && git log')).toBeNull();
    expect(await match('git status && git push origin main')).toBe('deny');
  });
});

describe('Bash deny rules and the case a program is typed in', () => {
  const managerOn = (platform: NodeJS.Platform) =>
    new PermissionRuleManager(projectDir, { configDir: path.join(tmpDir, 'config'), platform });

  it.each(['darwin', 'win32'] as const)('%s: a deny rule matches whatever case the command is typed in', async (platform) => {
    const rules = managerOn(platform);
    await rules.addRule('session', 'deny', 'Bash', 'rm *');
    await rules.addRule('session', 'allow', 'Bash', '');
    // Precondition: the exact case is denied and an unrelated command is not.
    expect(await rules.matchRule('Bash', { command: 'rm notes.txt' })).toBe('deny');
    expect(await rules.matchRule('Bash', { command: 'ls' })).toBe('allow');
    expect(await rules.matchRule('Bash', { command: 'RM notes.txt' })).toBe('deny');
    expect(await rules.matchRule('Bash', { command: 'Rm notes.txt' })).toBe('deny');
  });

  it('linux: names are case-sensitive there, so a different case is a different program', async () => {
    const rules = managerOn('linux');
    await rules.addRule('session', 'deny', 'Bash', 'rm *');
    expect(await rules.matchRule('Bash', { command: 'rm notes.txt' })).toBe('deny');
    expect(await rules.matchRule('Bash', { command: 'RM notes.txt' })).toBeNull();
  });

  it('an allow rule stays exact everywhere', async () => {
    const rules = managerOn('darwin');
    await rules.addRule('session', 'allow', 'Bash', 'npm test');
    expect(await rules.matchRule('Bash', { command: 'npm test' })).toBe('allow');
    expect(await rules.matchRule('Bash', { command: 'NPM TEST' })).toBeNull();
  });
});
