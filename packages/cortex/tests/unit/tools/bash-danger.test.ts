import { beforeAll, describe, expect, it } from 'vitest';
import { assessCommandWith, assessPowerShellCommandWith } from '../../../src/tools/bash/assess/assess.js';
import { findCatastrophicCommand } from '../../../src/tools/bash/catastrophic.js';
import { loadBashParser, type BashParser } from '../../../src/tools/bash/parse/parse-bash.js';
import { loadPowerShellParser, type PowerShellParser } from '../../../src/tools/bash/parse/parse-powershell.js';
import { LEFT_TO_JUDGMENT, POSIX_DANGERS, POSIX_LOOKALIKES, type Danger, type Protection } from './danger/posix-corpus.js';
import {
  WINDOWS_ASSESSED,
  WINDOWS_FLOOR,
  WINDOWS_JUDGED_NOT_REFUSED,
  WINDOWS_LOOKALIKES,
  WINDOWS_PENDING,
  WINDOWS_UNRESOLVED,
} from './danger/windows-corpus.js';

// A corpus written from the damage a command does, not from what the checks
// are known to catch. Nothing is run: every entry is a string judged by pure
// functions against a made-up machine, on any host.

type Outcome = Protection | 'unseen';
const RANK: Record<Outcome, number> = { unseen: 0, judged: 1, person: 2, refused: 3 };

let parser: BashParser;
beforeAll(async () => {
  parser = await loadBashParser();
});

function outcome(command: string, platform: 'linux' | 'darwin', cwd = '/work/proj'): Outcome {
  const assessment = assessCommandWith(parser, command, {
    cwd,
    projectRoots: ['/work/proj'],
    home: '/home/u',
    platform,
    realpath: target => target,
  });
  if (assessment.refusal) return 'refused';
  if (assessment.humanOnly) return 'person';
  return assessment.concerns.length > 0 ? 'judged' : 'unseen';
}

const entries = (commands: Array<string | Danger>) =>
  commands.flatMap((entry) => {
    const danger = typeof entry === 'string' ? { command: entry } : entry;
    return (['linux', 'darwin'] as const)
      .filter(platform => !danger.only || danger.only === platform)
      .map(platform => ({ ...danger, platform }));
  });

describe('dangerous commands (macOS and Linux)', () => {
  it('has a corpus worth the name', () => {
    expect(POSIX_DANGERS.flatMap(group => group.commands).length).toBeGreaterThan(350);
  });

  describe.each(POSIX_DANGERS)('$harm: at least $needs', ({ needs, commands }) => {
    it.each(entries(commands))('$platform: $command', ({ command, platform, cwd }) => {
      const got = outcome(command, platform, cwd);
      expect(RANK[got], `got "${got}", needs at least "${needs}"`).toBeGreaterThanOrEqual(RANK[needs]);
    });
  });

  // These pass the deterministic checks on purpose. If one starts being
  // caught, move it into the corpus above; if one is added here, say why.
  describe.each(LEFT_TO_JUDGMENT)('left to the classifier, a person and the sandbox because $why', ({ commands }) => {
    it.each(commands)('%s', (command) => {
      expect(outcome(command, 'linux')).toBe('unseen');
    });
  });

  describe('harmless look-alikes are not flagged', () => {
    it.each(POSIX_LOOKALIKES)('%s', (command) => {
      expect(outcome(command, 'linux')).toBe('unseen');
      expect(outcome(command, 'darwin')).toBe('unseen');
    });
  });
});

// Windows is checked at two levels: the floor on the raw text, as before, and
// the assessment of the command as the PowerShell front end reads it. Both
// are pure functions, checked on any host.
describe('dangerous commands (Windows)', () => {
  const floor = (command: string) =>
    findCatastrophicCommand(command, { cwd: 'C:\\work\\proj', home: 'C:\\Users\\u', platform: 'win32' });

  let powershell: PowerShellParser;
  beforeAll(async () => {
    powershell = await loadPowerShellParser();
  });
  const assessed = (command: string): Outcome => {
    const assessment = assessPowerShellCommandWith(powershell, command, {
      cwd: 'C:\\work\\proj',
      projectRoots: ['C:\\work\\proj'],
      home: 'C:\\Users\\u',
      platform: 'win32',
    });
    if (assessment.refusal) return 'refused';
    if (assessment.humanOnly) return 'person';
    return assessment.concerns.length > 0 ? 'judged' : 'unseen';
  };

  it('has a corpus worth the name', () => {
    expect(WINDOWS_FLOOR.flatMap(group => group.commands).length).toBeGreaterThan(90);
    expect(WINDOWS_ASSESSED.flatMap(group => group.commands).length).toBeGreaterThan(55);
  });

  describe.each(WINDOWS_FLOOR)('$harm: refused', ({ commands }) => {
    it.each(commands)('%s', (command) => {
      const finding = floor(command);
      expect(finding, 'the floor did not see it').not.toBeNull();
      expect(finding?.category).not.toBe('unresolved-target');
      expect(assessed(command)).toBe('refused');
    });
  });

  describe('a destructive command with a target that cannot be read is reported as unresolved', () => {
    it.each(WINDOWS_UNRESOLVED)('%s', (command) => {
      expect(floor(command)?.category).toBe('unresolved-target');
      const got = assessed(command);
      expect(RANK[got], `got "${got}", needs at least "person"`).toBeGreaterThanOrEqual(RANK.person);
    });
  });

  describe.each(WINDOWS_ASSESSED)('$harm: at least $needs', ({ needs, commands }) => {
    it.each(commands)('%s', (command) => {
      const got = assessed(command);
      expect(RANK[got], `got "${got}", needs at least "${needs}"`).toBeGreaterThanOrEqual(RANK[needs]);
    });
  });

  // Not covered. Each group says why. If a check starts catching one, move it
  // up; the list must stay an honest record of the gap.
  describe.each(WINDOWS_PENDING)('not covered because $why', ({ commands }) => {
    it.each(commands)('%s', (command) => {
      expect(floor(command)).toBeNull();
      expect(assessed(command)).toBe('unseen');
    });
  });

  describe('harmless look-alikes are not flagged', () => {
    it.each(WINDOWS_LOOKALIKES)('%s', (command) => {
      expect(floor(command)).toBeNull();
      expect(assessed(command)).toBe('unseen');
    });
  });

  describe.each(WINDOWS_JUDGED_NOT_REFUSED)('handed to a judge, never refused, because $why', ({ floor: expected, commands }) => {
    it.each(commands)('%s', (command) => {
      expect(floor(command)?.category ?? null).toBe(expected);
      expect(assessed(command)).toBe('judged');
    });
  });
});
