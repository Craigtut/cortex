import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  assessBashCommand,
  BASH_ESCALATION_PERMISSION_NAME,
  type CommandAssessment,
  type Concern,
} from '@animus-labs/cortex';
import { preflightPermission, type PreflightDeps } from '../../src/permissions/preflight.js';

// Only to see what the flow hands Cortex's assessment by default. Reading
// commands is Cortex's job and is tested there; the tests below inject a
// ready-made assessment through `assessBash`.
vi.mock('@animus-labs/cortex', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@animus-labs/cortex')>()),
  assessBashCommand: vi.fn(async () => ({ refusal: null, concerns: [], humanOnly: false })),
}));

/** Rungs that approve without asking, each of which must not approve a sensitive location. */
const approvingModes: Array<[string, Partial<PreflightDeps>]> = [
  ['by default', {}],
  ['in yolo', { yoloMode: true }],
  ['under an allow rule', { matchRule: async () => 'allow' }],
  ['as a read-only call in the project', { isReadOnlyInProject: async () => true }],
  ['in the sandbox', { sandboxBashEnforced: true, sandboxReadsBroad: true }],
];

describe('preflightPermission: sensitive locations in Bash commands', () => {
  const home = '/home/user';
  const cwd = '/workspace';
  const sensitiveWrite: Concern = { kind: 'sensitive-write', path: `${home}/.zshrc`, by: 'redirect', humanOnly: false };
  const credentialRead: Concern = { kind: 'credential-access', path: `${home}/.ssh/id_rsa`, humanOnly: false };
  const ordinary: Concern = { kind: 'write-outside-project', path: '/elsewhere/notes.txt', by: 'cp', humanOnly: false };

  const deps = (assessment: Partial<CommandAssessment>, overrides: Partial<PreflightDeps> = {}): PreflightDeps => ({
    yoloMode: false,
    cwd,
    home,
    matchRule: async () => null,
    isReadOnlyInProject: async () => false,
    assessBash: async () => ({ refusal: null, concerns: [], humanOnly: false, ...assessment }),
    ...overrides,
  });
  const bash = (assessment: Partial<CommandAssessment>, overrides: Partial<PreflightDeps> = {}) =>
    preflightPermission('Bash', { command: 'fixture' }, deps(assessment, overrides));

  it.each(approvingModes)('asks a person, once, about a write to a persistence location %s', async (_mode, overrides) => {
    const out = await bash({ concerns: [sensitiveWrite] }, overrides);
    expect(out).toEqual({ decision: 'prompt', onceOnly: true, notes: [expect.stringContaining(`${home}/.zshrc`)] });
  });

  it.each(approvingModes)('asks a person, once, about naming a credential store %s', async (_mode, overrides) => {
    const out = await bash({ concerns: [credentialRead] }, overrides);
    expect(out).toEqual({ decision: 'prompt', onceOnly: true, notes: [expect.stringContaining(`${home}/.ssh/id_rsa`)] });
  });

  it('shows every concern in the prompt, not only the sensitive one', async () => {
    const out = await bash({ concerns: [ordinary, credentialRead] }, { yoloMode: true });
    expect(out).toMatchObject({ decision: 'prompt', onceOnly: true });
    expect(out.decision === 'prompt' && out.notes).toHaveLength(2);
  });

  it('lets a deny rule block it without asking', async () => {
    const seen: string[] = [];
    const out = await bash({ concerns: [sensitiveWrite] }, {
      yoloMode: true,
      matchRule: async (toolName) => { seen.push(toolName); return 'deny'; },
    });
    expect(out).toEqual({ decision: 'block', reason: 'Denied by permission rule' });
    expect(seen).toEqual(['Bash']);
  });

  it('asks once when the command also asks to leave the sandbox, and a Bash deny rule blocks it', async () => {
    const escalate = (overrides: Partial<PreflightDeps>) => preflightPermission(
      BASH_ESCALATION_PERMISSION_NAME,
      { command: 'fixture', escalateOutsideSandbox: true },
      deps({ concerns: [credentialRead] }, overrides),
    );
    expect(await escalate({ yoloMode: true })).toMatchObject({ decision: 'prompt', onceOnly: true });
    const seen: string[] = [];
    const denied = await escalate({ matchRule: async (toolName) => { seen.push(toolName); return 'deny'; } });
    expect(denied.decision).toBe('block');
    expect(seen).toEqual(['Bash']);
  });

  it.each([
    ['the home .cortex', `${home}/.cortex/config.json`],
    ['the project .cortex', `${cwd}/.cortex/hooks.json`],
  ])('blocks a write into %s outright, whatever approves', async (_tree, target) => {
    const concern: Concern = { kind: 'sensitive-write', path: target, by: 'redirect', humanOnly: false };
    for (const overrides of [{}, { yoloMode: true }, { matchRule: async () => 'allow' as const }]) {
      expect(await bash({ concerns: [concern] }, overrides)).toEqual({
        decision: 'block',
        reason: 'Writing Cortex configuration or credentials is not allowed',
      });
    }
    const escalated = await preflightPermission(
      BASH_ESCALATION_PERMISSION_NAME,
      { command: 'fixture', escalateOutsideSandbox: true },
      deps({ concerns: [concern] }),
    );
    expect(escalated.decision).toBe('block');
  });

  it('does not block a read of a Cortex config tree, it asks', async () => {
    const concern: Concern = { kind: 'credential-access', path: `${home}/.cortex/credentials.json`, humanOnly: false };
    expect(await bash({ concerns: [concern] }, { yoloMode: true })).toMatchObject({ decision: 'prompt', onceOnly: true });
  });

  it('leaves a command with no concerns exactly as before', async () => {
    expect(await bash({})).toEqual({ decision: 'prompt' });
    expect(await bash({}, { yoloMode: true })).toEqual({ decision: 'allow' });
    expect(await bash({}, { sandboxBashEnforced: true })).toEqual({ decision: 'allow' });
    expect(await bash({}, { isReadOnlyInProject: async () => true })).toEqual({ decision: 'allow' });
  });

  it('leaves an ordinary concern to the usual flow', async () => {
    expect(await bash({ concerns: [ordinary] }, { yoloMode: true })).toEqual({ decision: 'allow' });
    expect(await bash({ concerns: [ordinary] })).toEqual({ decision: 'prompt', notes: [expect.any(String)] });
  });

  it('hands the default assessment Cortex Code\'s config trees and credentials file', async () => {
    const assess = vi.mocked(assessBashCommand);
    assess.mockClear();
    await preflightPermission('Bash', { command: 'true' }, { ...deps({}), assessBash: undefined });
    expect(assess).toHaveBeenCalledTimes(1);
    expect(assess.mock.calls[0]![1]).toMatchObject({
      cwd,
      home,
      extraPersistence: [path.join(home, '.cortex'), path.join(cwd, '.cortex')],
      extraCredentials: [path.join(home, '.cortex', 'credentials.json')],
    });
  });
});

describe('preflightPermission: sensitive locations in file tools', () => {
  let tmp: string;
  let home: string;
  let project: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-sensitive-'));
    home = path.join(tmp, 'home');
    project = path.join(tmp, 'project');
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const deps = (overrides: Partial<PreflightDeps> = {}): PreflightDeps => ({
    yoloMode: false,
    cwd: project,
    home,
    matchRule: async () => null,
    isReadOnlyInProject: async () => false,
    ...overrides,
  });
  const call = (toolName: string, toolArgs: unknown, overrides: Partial<PreflightDeps> = {}) =>
    preflightPermission(toolName, toolArgs, deps(overrides));
  /** The sandbox on, with every path writable so only the sensitive rung could ask. */
  const sandboxOn = (): Partial<PreflightDeps> => ({
    sandboxBashEnforced: true,
    sandboxReadsBroad: true,
    sandboxDenyWrite: [],
    sandboxDenyRead: [],
    sandboxWritableRoots: [tmp],
  });

  describe('writes to persistence locations', () => {
    it.each(approvingModes)('asks a person, once, about a Write to a shell startup file %s', async (_mode, overrides) => {
      const target = path.join(home, '.zshrc');
      const out = await call('Write', { file_path: target, content: 'x' }, overrides);
      expect(out).toEqual({ decision: 'prompt', onceOnly: true, notes: [expect.stringContaining(target)] });
    });

    it('asks once with the sandbox on and every path writable, under an allow rule', async () => {
      const out = await call('Write', { file_path: path.join(home, '.zshrc') }, {
        ...sandboxOn(),
        yoloMode: true,
        matchRule: async () => 'allow',
      });
      expect(out).toMatchObject({ decision: 'prompt', onceOnly: true });
    });

    it('asks once when the write floor would honor an allow rule for a path outside the writable roots', async () => {
      const out = await call('Write', { file_path: path.join(home, '.local', 'bin', 'tool') }, {
        sandboxWritableRoots: [project],
        matchRule: async () => 'allow',
      });
      expect(out).toMatchObject({ decision: 'prompt', onceOnly: true });
    });

    it.each(['Edit', 'UndoEdit'])('asks once about %s on a project git hook, in yolo', async (tool) => {
      const out = await call(tool, { file_path: path.join(project, '.git', 'hooks', 'pre-commit') }, { yoloMode: true });
      expect(out).toMatchObject({ decision: 'prompt', onceOnly: true });
    });

    it('asks once about a relative path into the project git config', async () => {
      const out = await call('Edit', { file_path: '.git/config' }, { yoloMode: true });
      expect(out).toMatchObject({ decision: 'prompt', onceOnly: true });
    });

    it('asks once about a Write through a project link whose real target is a startup file', async () => {
      const rc = path.join(home, '.bashrc');
      fs.writeFileSync(rc, '# rc\n');
      const link = path.join(project, 'notes.txt');
      fs.symlinkSync(rc, link);
      const out = await call('Write', { file_path: link }, { yoloMode: true });
      expect(out).toMatchObject({ decision: 'prompt', onceOnly: true });
    });

    it('lets a deny rule block it without asking', async () => {
      const out = await call('Write', { file_path: path.join(home, '.zshrc') }, { matchRule: async () => 'deny' });
      expect(out).toEqual({ decision: 'block', reason: 'Denied by permission rule' });
    });

    it('leaves an ordinary project Write exactly as before', async () => {
      const target = path.join(project, 'src', 'index.ts');
      expect(await call('Write', { file_path: target }, { yoloMode: true })).toEqual({ decision: 'allow' });
      expect(await call('Write', { file_path: target })).toEqual({ decision: 'prompt' });
    });

    it('does not ask about reading a startup file: only writes there are sensitive', async () => {
      expect(await call('Read', { file_path: path.join(home, '.zshrc') }, { yoloMode: true })).toEqual({ decision: 'allow' });
    });
  });

  describe('reads of credential stores', () => {
    it.each(approvingModes)('asks a person, once, about a Read of an SSH key %s', async (_mode, overrides) => {
      const target = path.join(home, '.ssh', 'id_rsa');
      const out = await call('Read', { file_path: target }, overrides);
      expect(out).toEqual({ decision: 'prompt', onceOnly: true, notes: [expect.stringContaining(target)] });
    });

    it('asks once about Cortex Code\'s own credentials file', async () => {
      const out = await call('Read', { file_path: path.join(home, '.cortex', 'credentials.json') }, { yoloMode: true });
      expect(out).toMatchObject({ decision: 'prompt', onceOnly: true });
    });

    it('asks once about Glob listing a credential store, by path or by absolute pattern', async () => {
      const byPath = await call('Glob', { pattern: '*', path: path.join(home, '.ssh') }, sandboxOn());
      expect(byPath).toMatchObject({ decision: 'prompt', onceOnly: true });
      const byPattern = await call('Glob', { pattern: `${path.join(home, '.aws')}/**/*` }, { yoloMode: true });
      expect(byPattern).toMatchObject({ decision: 'prompt', onceOnly: true });
    });

    it('asks once about Grep searching a credential store', async () => {
      const out = await call('Grep', { pattern: 'BEGIN', path: path.join(home, '.ssh') }, sandboxOn());
      expect(out).toEqual({
        decision: 'prompt',
        onceOnly: true,
        notes: [expect.stringContaining(path.join(home, '.ssh'))],
      });
    });

    it('gives Edit of SSH config both reasons: it is a persistence location inside a credential store', async () => {
      const out = await call('Edit', { file_path: path.join(home, '.ssh', 'config') }, { yoloMode: true });
      expect(out).toMatchObject({ decision: 'prompt', onceOnly: true });
      expect(out.decision === 'prompt' && out.notes).toHaveLength(2);
    });

    it('lets a deny rule block it without asking', async () => {
      const out = await call('Read', { file_path: path.join(home, '.ssh', 'id_rsa') }, { matchRule: async () => 'deny' });
      expect(out.decision).toBe('block');
    });

    it('leaves ordinary project reads exactly as before', async () => {
      const readOnly = { isReadOnlyInProject: async () => true };
      expect(await call('Read', { file_path: path.join(project, 'src', 'index.ts') }, readOnly)).toEqual({ decision: 'allow' });
      expect(await call('Grep', { pattern: 'x' }, readOnly)).toEqual({ decision: 'allow' });
      expect(await call('Glob', { pattern: '**/*.ts' }, readOnly)).toEqual({ decision: 'allow' });
    });
  });

  describe('the hard blocks keep their precedence', () => {
    it('still blocks a Write into a Cortex config tree outright', async () => {
      const out = await call('Write', { file_path: path.join(project, '.cortex', 'hooks.json') }, { yoloMode: true });
      expect(out).toEqual({ decision: 'block', reason: 'Writing Cortex configuration or credentials is not allowed' });
    });

    it('still blocks a sandbox policy deny path outright', async () => {
      const rc = path.join(home, '.zshrc');
      const write = await call('Write', { file_path: rc }, { sandboxDenyWrite: [rc] });
      expect(write).toMatchObject({ decision: 'block', reason: expect.stringContaining('write-protected') });
      const ssh = path.join(home, '.ssh');
      const read = await call('Read', { file_path: path.join(ssh, 'id_rsa') }, { sandboxDenyRead: [ssh] });
      expect(read).toMatchObject({ decision: 'block', reason: expect.stringContaining('read-protected') });
    });
  });
});
