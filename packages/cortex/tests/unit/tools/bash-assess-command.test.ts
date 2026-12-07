import { describe, expect, it } from 'vitest';
import { assessBashCommand, type BashAssessContext } from '../../../src/tools/bash/assess/assess-command.js';

const context: BashAssessContext = {
  cwd: '/work/proj',
  projectRoots: ['/work/proj'],
  home: '/home/u',
  platform: 'linux',
  shell: '/bin/bash',
  searchPath: '/usr/bin:/work/proj/.venv/bin',
  realpath: target => target,
};
const assess = (command: string, overrides: Partial<BashAssessContext> = {}) => assessBashCommand(command, { ...context, ...overrides });

describe('assessBashCommand', () => {
  describe('the read-only proof', () => {
    it.each(['ls -la', 'git status', 'cat src/index.ts | head -20', 'grep -rn TODO src', 'cat /tmp/out.log'])('holds for %s', async (command) => {
      expect(await assess(command)).toMatchObject({ refusal: null, concerns: [], readOnly: true });
    });

    it.each(['npm test', 'echo x > out.txt', 'rm -rf build', 'cat /etc/hosts', 'ls ~', 'cat $FILE'])('does not hold for %s', async (command) => {
      expect((await assess(command)).readOnly).toBe(false);
    });

    it('is withheld from a command that carries any concern, however it reads', async () => {
      const key = await assess('cat ~/.ssh/id_rsa', { projectRoots: ['/home/u'], cwd: '/home/u' });
      expect(key.concerns.map(concern => concern.kind)).toEqual(['credential-access']);
      expect(key.readOnly).toBe(false);
      // The same shape with nothing against it is proven, so the concern is what withheld it.
      expect((await assess('cat ~/notes/a.txt', { projectRoots: ['/home/u'], cwd: '/home/u' })).readOnly).toBe(true);
    });

    // zsh and fish give some of the same text another meaning.
    it.each(['/bin/zsh', '/usr/bin/fish', '/usr/local/bin/nu'])('is withheld when the command runs under %s', async (shell) => {
      expect((await assess('ls -la', { shell })).readOnly).toBe(false);
    });

    it.each(['/bin/sh', '/usr/bin/dash', '/opt/local/bin/bash'])('is offered under %s', async (shell) => {
      expect((await assess('ls -la', { shell })).readOnly).toBe(true);
    });

    it('is withheld when the command starts outside the project', async () => {
      expect((await assess('ls', { cwd: '/home/u' })).readOnly).toBe(false);
    });

    it('reads names without regard to case on macOS', async () => {
      expect((await assess('LS -la', { platform: 'darwin' })).readOnly).toBe(true);
      expect((await assess('LS -la')).readOnly).toBe(false);
    });

    it('is not offered on Windows, where the command is not read as bash', async () => {
      const assessment = await assess('ls', { platform: 'win32', cwd: 'C:\\work\\proj', projectRoots: ['C:\\work\\proj'], home: 'C:\\Users\\u' });
      expect(assessment.readOnly ?? false).toBe(false);
    });
  });

  describe('folders on PATH', () => {
    it('reports a write into one as a sensitive write', async () => {
      const assessment = await assess('cp tool .venv/bin/ls');
      expect(assessment.concerns.map(concern => concern.kind)).toEqual(['sensitive-write']);
      expect(assessment.readOnly).toBe(false);
    });

    it('leaves a write beside one alone', async () => {
      expect(await assess('cp tool .venv/lib/tool')).toMatchObject({ refusal: null, concerns: [] });
    });
  });
});
