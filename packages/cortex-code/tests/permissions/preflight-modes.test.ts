import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BASH_ESCALATION_PERMISSION_NAME, type CommandAssessment, type Concern } from '@animus-labs/cortex';
import type { PermissionMode } from '../../src/permissions/mode.js';
import { preflightPermission, type PreflightDeps, type PreflightOutcome } from '../../src/permissions/preflight.js';

// Reading commands is Cortex's job and is tested there. Every Bash case here
// injects a ready-made assessment and checks only who is asked to approve it.

const MODES: PermissionMode[] = ['ask', 'auto', 'bypass'];
const concern = (kind: string, extra: Record<string, unknown> = {}, humanOnly = false) =>
  ({ kind, humanOnly, ...extra }) as unknown as Concern;

const ORDINARY = concern('write-outside-project', { path: '/elsewhere/notes.txt', by: 'cp' });
const UNCERTAIN = concern('uncertain', { detail: 'a syntax error' });
const DESTRUCTIVE = concern('destructive-unresolved-target', { detail: 'rm -rf "$X/cache"' });
const PERSON_ONLY = concern('deletes-project', { path: '/workspace' }, true);
const SENSITIVE = concern('sensitive-write', { path: '/home/user/.zshrc', by: 'redirect' });

let project: string;
let outside: string;
beforeAll(() => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-modes-')));
  project = path.join(tmp, 'project');
  outside = path.join(tmp, 'elsewhere');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(outside);
});
afterAll(() => fs.rmSync(path.dirname(project), { recursive: true, force: true }));

function flow(mode: PermissionMode, overrides: Partial<PreflightDeps> = {}) {
  const base = (): PreflightDeps => ({
    mode,
    cwd: project,
    home: '/home/user',
    matchRule: async () => null,
    isReadOnlyInProject: async () => false,
    ...overrides,
  });
  return {
    bash: (assessment: Partial<CommandAssessment> = {}, more: Partial<PreflightDeps> = {}): Promise<PreflightOutcome> =>
      preflightPermission('Bash', { command: 'a command' }, {
        ...base(),
        assessBash: async () => ({ refusal: null, concerns: [], humanOnly: false, ...assessment }),
        ...more,
      }),
    tool: (name: string, args: unknown, more: Partial<PreflightDeps> = {}): Promise<PreflightOutcome> =>
      preflightPermission(name, args, { ...base(), ...more }),
  };
}

describe('permission modes', () => {
  describe('what holds in every mode', () => {
    it.each(MODES)('%s: a refused command is blocked', async (mode) => {
      const out = await flow(mode).bash({ refusal: { category: 'floor', reason: 'deletes the system' } });
      expect(out).toEqual({ decision: 'block', reason: 'deletes the system' });
    });

    it.each(MODES)('%s: a person-only concern asks a person, once', async (mode) => {
      const out = await flow(mode).bash({ concerns: [PERSON_ONLY], humanOnly: true });
      expect(out).toMatchObject({ decision: 'prompt', onceOnly: true });
    });

    it.each(MODES)('%s: leaving the sandbox asks a person', async (mode) => {
      const out = await preflightPermission(BASH_ESCALATION_PERMISSION_NAME, { command: 'npm install' }, {
        mode, cwd: project, home: '/home/user', matchRule: async () => null, isReadOnlyInProject: async () => false,
        assessBash: async () => ({ refusal: null, concerns: [], humanOnly: false }),
      });
      expect(out.decision).toBe('prompt');
    });

    it.each(MODES)('%s: a deny rule blocks', async (mode) => {
      const deny = { matchRule: async () => 'deny' as const };
      expect((await flow(mode, deny).bash()).decision).toBe('block');
      expect((await flow(mode, deny).bash({ readOnly: true })).decision).toBe('block');
      expect((await flow(mode, deny).tool('Write', { file_path: path.join(project, 'src', 'a.ts') })).decision).toBe('block');
      expect((await flow(mode, deny).tool('mcp__server__tool', {})).decision).toBe('block');
    });

    it.each(MODES)('%s: a command proven read-only runs', async (mode) => {
      expect(await flow(mode).bash({ readOnly: true })).toEqual({ decision: 'allow' });
    });

    it.each(MODES)('%s: a read-only proof is ignored on a command that carries a concern', async (mode) => {
      const out = await flow(mode).bash({ readOnly: true, concerns: [DESTRUCTIVE] });
      expect(out.decision).not.toBe('allow');
    });

    it.each(MODES)('%s: a read inside the project runs', async (mode) => {
      const out = await flow(mode, { isReadOnlyInProject: async () => true }).tool('Read', { file_path: path.join(project, 'src', 'a.ts') });
      expect(out).toEqual({ decision: 'allow' });
    });
  });

  describe('a background task', () => {
    const typed = (mode: PermissionMode, assessment: Partial<CommandAssessment> = {}, more: Partial<PreflightDeps> = {}) =>
      flow(mode, {
        assessBash: async () => ({ refusal: null, concerns: [], humanOnly: false, ...assessment }),
        ...more,
      }).tool('TaskOutput', { task_id: 't1', action: 'send', input: 'text for the process' });

    it.each(MODES)('%s: reading its output runs', async (mode) => {
      expect(await flow(mode).tool('TaskOutput', { task_id: 't1', action: 'poll' })).toEqual({ decision: 'allow' });
    });

    it('stopping it asks in ask and runs in auto and bypass', async () => {
      const kill = { task_id: 't1', action: 'kill' };
      expect((await flow('ask').tool('TaskOutput', kill)).decision).toBe('prompt');
      expect(await flow('auto').tool('TaskOutput', kill)).toEqual({ decision: 'allow' });
      expect(await flow('bypass').tool('TaskOutput', kill)).toEqual({ decision: 'allow' });
    });

    it('hands the typed text, not the tool call, to the assessment', async () => {
      const seen: string[] = [];
      await flow('auto', {
        assessBash: async (command) => { seen.push(command); return { refusal: null, concerns: [], humanOnly: false }; },
      }).tool('TaskOutput', { task_id: 't1', action: 'send', input: 'text for the process' });
      expect(seen).toEqual(['text for the process']);
    });

    it.each(MODES)('%s: typed text the floor refuses is blocked', async (mode) => {
      const out = await typed(mode, { refusal: { category: 'floor', reason: 'deletes the system' } });
      expect(out).toEqual({ decision: 'block', reason: 'deletes the system' });
    });

    it.each(MODES)('%s: typed text with a person-only concern asks a person', async (mode) => {
      expect(await typed(mode, { concerns: [PERSON_ONLY], humanOnly: true })).toMatchObject({ decision: 'prompt', onceOnly: true });
    });

    it('typed text goes to a person in ask, the classifier in auto, and runs in bypass', async () => {
      const note = [expect.stringContaining('background process')];
      expect(await typed('ask')).toEqual({ decision: 'prompt', notes: note });
      expect(await typed('auto')).toEqual({ decision: 'judge', ifBlocked: 'block', notes: note });
      expect(await typed('bypass')).toEqual({ decision: 'allow' });
    });

    it.each(MODES)('%s: typed text is never taken as proven read-only', async (mode) => {
      const out = await typed(mode, { readOnly: true });
      expect(out.decision).toBe(mode === 'bypass' ? 'allow' : mode === 'auto' ? 'judge' : 'prompt');
    });

    it('typed text that reaches a sensitive location is treated as a command that does', async () => {
      expect(await typed('auto', { concerns: [SENSITIVE] })).toMatchObject({ decision: 'prompt', onceOnly: true });
      expect(await typed('bypass', { concerns: [SENSITIVE] })).toMatchObject({ decision: 'judge', ifBlocked: 'ask' });
      expect(await typed('bypass', { concerns: [UNCERTAIN] })).toMatchObject({ decision: 'judge', ifBlocked: 'ask' });
    });
  });

  describe('ask', () => {
    const ask = flow('ask');

    it('asks about a command that is not read-only, with or without a sandbox', async () => {
      expect(await ask.bash()).toEqual({ decision: 'prompt' });
      expect(await ask.bash({}, { sandboxBashEnforced: true })).toEqual({ decision: 'prompt' });
    });

    it('tells the prompt what the assessment found', async () => {
      expect(await ask.bash({ concerns: [ORDINARY] })).toEqual({ decision: 'prompt', notes: [expect.stringContaining('/elsewhere/notes.txt')] });
    });

    it('asks about an edit inside the project', async () => {
      expect((await ask.tool('Write', { file_path: path.join(project, 'src', 'a.ts') })).decision).toBe('prompt');
    });

    it('lets an allow rule approve, broad or not', async () => {
      const seen: unknown[] = [];
      const rules = flow('ask', { matchRule: async (_tool, _args, options) => { seen.push(options?.narrowOnly); return 'allow'; } });
      expect((await rules.bash()).decision).toBe('allow');
      expect(seen.every(narrow => narrow !== true)).toBe(true);
    });

    it('asks about a destructive command with an unknown target, whatever the rules say', async () => {
      const out = await flow('ask', { matchRule: async () => 'allow' }).bash({ concerns: [DESTRUCTIVE] });
      expect(out).toMatchObject({ decision: 'prompt' });
    });

    it('asks a person about a sensitive location', async () => {
      expect(await ask.bash({ concerns: [SENSITIVE] })).toMatchObject({ decision: 'prompt', onceOnly: true });
    });
  });

  describe('auto', () => {
    const auto = flow('auto');

    it('sends a command that is not read-only to the classifier, whose block is final', async () => {
      expect(await auto.bash()).toEqual({ decision: 'judge', ifBlocked: 'block' });
      expect(await auto.bash({ concerns: [ORDINARY] })).toEqual({
        decision: 'judge', ifBlocked: 'block', notes: [expect.stringContaining('/elsewhere/notes.txt')],
      });
      expect((await auto.bash({ concerns: [UNCERTAIN] })).decision).toBe('judge');
    });

    it('sends sandboxed Bash to the classifier too', async () => {
      expect(await auto.bash({}, { sandboxBashEnforced: true })).toEqual({ decision: 'judge', ifBlocked: 'block' });
    });

    it('runs an edit inside the project', async () => {
      for (const tool of ['Write', 'Edit', 'UndoEdit']) {
        expect(await auto.tool(tool, { file_path: path.join(project, 'src', 'a.ts') })).toEqual({ decision: 'allow' });
      }
    });

    it('sends a write outside the project to the classifier', async () => {
      const out = await auto.tool('Write', { file_path: path.join(outside, 'notes.txt') });
      expect(out).toEqual({ decision: 'judge', ifBlocked: 'block', notes: [expect.stringContaining('writes outside the project')] });
    });

    it('counts a link out of the project as outside it', async () => {
      const link = path.join(project, 'link-out');
      fs.symlinkSync(outside, link);
      try {
        expect((await auto.tool('Write', { file_path: path.join(link, 'notes.txt') })).decision).toBe('judge');
      } finally {
        fs.unlinkSync(link);
      }
    });

    it('sends a read outside the project to the classifier', async () => {
      for (const [tool, args] of [
        ['Read', { file_path: path.join(outside, 'notes.txt') }],
        ['Grep', { pattern: 'x', path: outside }],
        ['Glob', { pattern: '*', path: outside }],
      ] as const) {
        expect(await auto.tool(tool, args)).toMatchObject({
          decision: 'judge', ifBlocked: 'block', notes: [expect.stringContaining('reads outside the project')],
        });
      }
    });

    it('runs a read anywhere the sandbox lets the shell read', async () => {
      expect(await auto.tool('Read', { file_path: path.join(outside, 'notes.txt') }, { sandboxReadsBroad: true })).toEqual({ decision: 'allow' });
    });

    it('sends WebFetch to the classifier unless the network policy gates it by host', async () => {
      expect(await auto.tool('WebFetch', { url: 'https://example.invalid' })).toEqual({ decision: 'judge', ifBlocked: 'block' });
      expect(await auto.tool('WebFetch', { url: 'https://example.invalid' }, { webFetchNetworkGated: true })).toEqual({ decision: 'allow' });
    });

    it('asks a person about a tool it knows nothing about', async () => {
      expect(await auto.tool('mcp__server__tool', { anything: true })).toEqual({ decision: 'prompt' });
    });

    it('asks only for narrow allow rules, so a broad one cannot switch the classifier off', async () => {
      const seen: unknown[] = [];
      const rules = flow('auto', { matchRule: async (_tool, _args, options) => { seen.push(options?.narrowOnly); return null; } });
      await rules.bash();
      expect(seen).toContain(true);
      // A rule that does match (a narrow one) still approves.
      expect(await flow('auto', { matchRule: async () => 'allow' }).bash()).toEqual({ decision: 'allow' });
    });

    it('asks a person about a sensitive location: a classifier is not enough', async () => {
      expect(await auto.bash({ concerns: [SENSITIVE] })).toMatchObject({ decision: 'prompt', onceOnly: true });
    });

    it('sends a destructive command with an unknown target to the classifier, then a person', async () => {
      const out = await flow('auto', { matchRule: async () => 'allow' }).bash({ concerns: [DESTRUCTIVE] });
      expect(out).toMatchObject({ decision: 'judge', ifBlocked: 'ask' });
    });
  });

  describe('reads outside the project that were granted', () => {
    const file = () => path.join(outside, 'lib.h');
    const nested = () => path.join(outside, 'deep', 'lib.h');
    const roots = () => ({ readGrants: { roots: [outside], directories: [] } });
    const folder = () => ({ readGrants: { roots: [], directories: [outside] } });

    it('precondition: without a grant the read is asked about or judged', async () => {
      expect((await flow('ask').tool('Read', { file_path: file() })).decision).toBe('prompt');
      expect((await flow('auto').tool('Read', { file_path: file() })).decision).toBe('judge');
    });

    it.each(['ask', 'auto'] as const)('%s: a granted root covers reads and searches at any depth', async (mode) => {
      const granted = flow(mode, roots());
      expect(await granted.tool('Read', { file_path: file() })).toEqual({ decision: 'allow' });
      expect(await granted.tool('Read', { file_path: nested() })).toEqual({ decision: 'allow' });
      expect(await granted.tool('Grep', { pattern: 'x', path: outside })).toEqual({ decision: 'allow' });
      expect(await granted.tool('Glob', { pattern: '**/*.h', path: path.join(outside, 'deep') })).toEqual({ decision: 'allow' });
    });

    it('a granted folder covers the files directly in it, and nothing else', async () => {
      const granted = flow('auto', folder());
      expect(await granted.tool('Read', { file_path: file() })).toEqual({ decision: 'allow' });
      expect((await granted.tool('Read', { file_path: nested() })).decision).toBe('judge');
      expect((await granted.tool('Grep', { pattern: 'x', path: outside })).decision).toBe('judge');
      expect((await granted.tool('Glob', { pattern: '*', path: outside })).decision).toBe('judge');
      // A search that starts in a subfolder reads a whole tree; the subfolder
      // sitting directly in the granted folder does not make it a file there.
      fs.mkdirSync(path.join(outside, 'deep'), { recursive: true });
      expect((await granted.tool('Glob', { pattern: '**/*', path: path.join(outside, 'deep') })).decision).toBe('judge');
      expect((await granted.tool('Grep', { pattern: 'x', path: path.join(outside, 'deep') })).decision).toBe('judge');
    });

    it('does not cover a link that leaves the granted place', async () => {
      const elsewhere = path.join(path.dirname(outside), 'private');
      fs.mkdirSync(elsewhere, { recursive: true });
      fs.writeFileSync(path.join(elsewhere, 'secret.txt'), 'x');
      const link = path.join(outside, 'link.txt');
      fs.symlinkSync(path.join(elsewhere, 'secret.txt'), link);
      try {
        expect((await flow('auto', roots()).tool('Read', { file_path: link })).decision).toBe('judge');
        expect((await flow('auto', folder()).tool('Read', { file_path: link })).decision).toBe('judge');
      } finally {
        fs.unlinkSync(link);
      }
    });

    it('never covers a write', async () => {
      expect((await flow('auto', roots()).tool('Write', { file_path: file() })).decision).toBe('judge');
    });

    it('does not outrank a credential store or a deny rule', async () => {
      const home = path.dirname(project);
      const everything = { home, readGrants: { roots: [home], directories: [path.join(home, '.ssh')] } };
      const key = { file_path: path.join(home, '.ssh', 'id_ed25519') };
      expect(await flow('auto', everything).tool('Read', key)).toMatchObject({ decision: 'prompt', onceOnly: true });
      expect((await flow('auto', { ...roots(), matchRule: async () => 'deny' }).tool('Read', { file_path: file() })).decision).toBe('block');
    });

    it('tells the caller which file a judged Read is for, so its folder can be remembered', async () => {
      const read = await flow('auto').tool('Read', { file_path: file() });
      expect(read).toMatchObject({ decision: 'judge', readTarget: file() });
      const search = await flow('auto').tool('Grep', { pattern: 'x', path: outside });
      expect(search).toMatchObject({ decision: 'judge' });
      expect(search).not.toHaveProperty('readTarget');
    });
  });

  describe('bypass', () => {
    const bypass = flow('bypass');

    it('runs commands, edits, fetches and unknown tools without asking', async () => {
      expect(await bypass.bash()).toEqual({ decision: 'allow' });
      expect(await bypass.bash({ concerns: [ORDINARY] })).toEqual({ decision: 'allow' });
      expect(await bypass.tool('Write', { file_path: path.join(outside, 'notes.txt') })).toEqual({ decision: 'allow' });
      expect(await bypass.tool('WebFetch', { url: 'https://example.invalid' })).toEqual({ decision: 'allow' });
      expect(await bypass.tool('mcp__server__tool', {})).toEqual({ decision: 'allow' });
    });

    it('sends a sensitive location to the classifier, then a person', async () => {
      expect(await bypass.bash({ concerns: [SENSITIVE] })).toMatchObject({ decision: 'judge', ifBlocked: 'ask' });
      const write = await flow('bypass', { home: path.dirname(project) }).tool('Write', { file_path: path.join(path.dirname(project), '.zshrc') });
      expect(write).toMatchObject({ decision: 'judge', ifBlocked: 'ask', notes: [expect.any(String)] });
    });

    it('sends a destructive command with an unknown target to the classifier, then a person', async () => {
      expect(await bypass.bash({ concerns: [DESTRUCTIVE] })).toMatchObject({ decision: 'judge', ifBlocked: 'ask' });
    });

    it('sends a command that could not be fully read to the classifier, then a person', async () => {
      expect(await bypass.bash({ concerns: [UNCERTAIN] })).toMatchObject({ decision: 'judge', ifBlocked: 'ask' });
    });

    it('still keeps a write out of the sandbox\'s writable folders for a person', async () => {
      const out = await bypass.tool('Write', { file_path: path.join(outside, 'notes.txt') }, { sandboxWritableRoots: [project] });
      expect(out.decision).toBe('prompt');
    });
  });
});
