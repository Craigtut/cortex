import { describe, expect, it } from 'vitest';
import { listShellCommands, type ShellCommandListing } from '../../../src/tools/bash/list-commands.js';

// These are strings handed to a parser. Nothing here is run.

async function list(command: string): Promise<ShellCommandListing> {
  const listing = await listShellCommands(command, { platform: 'linux' });
  if (listing === null) throw new Error('expected a listing');
  return listing;
}
const words = async (command: string) => (await list(command)).commands.map(each => each.words);

describe('listShellCommands', () => {
  it('lists each command of a sequence and each stage of a pipeline', async () => {
    expect(await words('git status && npm test | tee log; ls')).toEqual(['git status', 'npm test', 'tee log', 'ls']);
  });

  it('lists the commands inside substitutions as well as the command that holds them', async () => {
    expect(await words('echo "$(date)" `whoami`')).toEqual(['date', 'whoami', 'echo "$(date)" `whoami`']);
    expect(await words('diff <(sort a) <(sort b)')).toEqual(expect.arrayContaining(['sort a', 'sort b']));
  });

  it('lists the commands in text handed to another shell', async () => {
    expect(await words("bash -c 'npm test && git push'")).toEqual(["bash -c 'npm test && git push'", 'npm test', 'git push']);
    expect(await words("eval 'git push'")).toContain('git push');
    expect(await words('sh <<EOF\ngit push\nEOF')).toContain('git push');
  });

  it('lists the commands in loops, branches, groups and function bodies', async () => {
    expect(await words('for f in a b; do cat "$f"; done')).toEqual(['cat "$f"']);
    expect(await words('if true; then ls; else pwd; fi')).toEqual(['true', 'ls', 'pwd']);
    expect(await words('( cd /tmp && ls )')).toEqual(['cd /tmp', 'ls']);
    expect(await words('f() { git push; }; f')).toEqual(['git push', 'f']);
  });

  it('says what a wrapper hands control to', async () => {
    const [command] = (await list('sudo -u root timeout 5 npm run build')).commands;
    expect(command).toMatchObject({ words: 'sudo -u root timeout 5 npm run build', wraps: 'npm run build' });
    expect((await list('env A=1 node x.js')).commands[0]!.wraps).toBe('node x.js');
    expect((await list('npm run build')).commands[0]!.wraps).toBeNull();
  });

  it('keeps assignments in the source and out of the words', async () => {
    expect((await list('FOO=1 git status')).commands).toEqual([
      { source: 'FOO=1 git status', words: 'git status', wraps: null, writes: [] },
    ]);
    expect((await list('X=1')).commands).toEqual([{ source: 'X=1', words: '', wraps: null, writes: [] }]);
  });

  it('reports the files a command writes through redirects, its own and its groups\'', async () => {
    const writes = async (command: string) => (await list(command)).commands.map(each => each.writes);
    expect(await writes('npm test > out.txt 2>&1')).toEqual([['out.txt']]);
    expect(await writes('npm test >> "$LOG"')).toEqual([['"$LOG"']]);
    expect(await writes('{ npm test; ls; } > out.txt')).toEqual([['out.txt'], ['out.txt']]);
    expect(await writes('for f in a; do cat "$f" > one; done > all')).toEqual([['one', 'all']]);
    // Reading, duplicating and discarding are not writes to a file.
    expect(await writes('sort < in.txt 2>/dev/null 2>&1')).toEqual([[]]);
  });

  it('is complete for a script it read in full, and for one with nothing to run', async () => {
    expect((await list('git status && ls')).complete).toBe(true);
    expect(await list('')).toEqual({ commands: [], complete: true });
    expect(await list('# a comment')).toEqual({ commands: [], complete: true });
  });

  it('is not complete when part of the script could not be read', async () => {
    expect((await list('echo "unterminated')).complete).toBe(false);
    expect((await list('eval "$SCRIPT"')).complete).toBe(false);
    expect((await list('timeout $T ls')).complete).toBe(false);
  });

});

describe('listShellCommands on Windows', () => {
  async function listWindows(command: string): Promise<ShellCommandListing> {
    const listing = await listShellCommands(command, { platform: 'win32' });
    if (listing === null) throw new Error('expected a listing');
    return listing;
  }
  const windowsWords = async (command: string) => (await listWindows(command)).commands.map(each => each.words);

  it('reads the script as PowerShell', async () => {
    expect(await windowsWords('git status; npm test | Out-File log.txt')).toEqual(['git status', 'npm test', 'Out-File log.txt']);
    // Precondition for the line above meaning anything: bash reads `|` the same, but not this.
    expect(await windowsWords('Remove-Item -Recurse -Force build')).toEqual(['Remove-Item -Recurse -Force build']);
  });

  it('lists the commands in text handed to cmd or another PowerShell', async () => {
    expect(await windowsWords('cmd /c "rd /s /q build"')).toContain('rd /s /q build');
    expect(await windowsWords("powershell -Command 'Remove-Item notes.txt'")).toContain('Remove-Item notes.txt');
  });

  it('reports files written by redirects, and not discarded output', async () => {
    const writes = async (command: string) => (await listWindows(command)).commands.map(each => each.writes);
    expect(await writes('npm test > out.txt')).toEqual([['out.txt']]);
    expect(await writes('npm test > $null')).toEqual([[]]);
    expect(await writes('npm test 2> NUL')).toEqual([[]]);
  });

  it('is not complete for syntax it does not model', async () => {
    expect((await listWindows('git status')).complete).toBe(true);
    expect((await listWindows('Get-ChildItem | ForEach-Object { Remove-Item $_ }')).complete).toBe(false);
  });
});
