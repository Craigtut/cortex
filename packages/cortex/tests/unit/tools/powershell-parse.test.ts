import { beforeAll, describe, expect, it } from 'vitest';
import { listItems, plainValue, type ParsedCommand, type ParsedScript, type Word } from '../../../src/tools/bash/parse/model.js';
import { loadPowerShellParser, type PowerShellParser } from '../../../src/tools/bash/parse/parse-powershell.js';
import { readPowerShellSyntax } from '../../../src/tools/bash/parse/powershell-syntax.js';

let parser: PowerShellParser;
beforeAll(async () => {
  parser = await loadPowerShellParser();
});

/** A word as text, with each part that is not literal marked: `<$name>`, `<~>`, `<*>`, `<,>`, `<?>`. */
const show = (word: Word | null): string | null => word && word.parts.map((part) => {
  switch (part.kind) {
    case 'literal': return part.value;
    case 'home': return '<~>';
    case 'variable': return `<$${part.name}>`;
    case 'glob': return `<${part.pattern}>`;
    case 'separator': return '<,>';
    case 'substitution': return '<()>';
    default: return '<?>';
  }
}).join('');
const read = (command: ParsedCommand) => [show(command.name), ...command.args.map(show)];
const named = (script: ParsedScript) => script.commands.filter(command => command.name !== null);
const only = (source: string) => {
  const script = parser.parse(source);
  expect(script.uncertain, `"${source}" should be read in full`).toEqual([]);
  return script;
};
const details = (source: string) => parser.parse(source).uncertain.map(u => `${u.reason}: ${u.detail}`);
const scopeKinds = (script: ParsedScript, command: ParsedCommand) => {
  const kinds: string[] = [];
  for (let scope: number | null = command.scope; scope !== null; scope = script.scopes[scope]!.parent) {
    kinds.push(script.scopes[scope]!.kind);
  }
  return kinds;
};

describe('PowerShell parser', () => {
  describe('what is read exactly', () => {
    it('reads a command, its parameters and its bare arguments', () => {
      const script = only('Remove-Item -Recurse -Force C:\\work\\build');
      expect(script.commands.map(read)).toEqual([['Remove-Item', '-Recurse', '-Force', 'C:\\work\\build']]);
      expect(script.commands[0]!.connector).toBeNull();
    });

    it('reads statement lists and pipelines with their connectors', () => {
      const script = only('git status; npm test && echo done || echo failed\nGet-ChildItem . | Sort-Object Name');
      expect(script.commands.map(command => [command.connector, show(command.name)])).toEqual([
        [null, 'git'], [';', 'npm'], ['&&', 'echo'], ['||', 'echo'], [';', 'Get-ChildItem'], ['|', 'Sort-Object'],
      ]);
    });

    it('removes quotes, with a doubled quote standing for itself', () => {
      const script = only('Write-Output \'it\'\'s\' "a ""b"" c" \'C:\\Program Files\\x\' ""');
      expect(read(script.commands[0]!)).toEqual(['Write-Output', "it's", 'a "b" c', 'C:\\Program Files\\x', '']);
    });

    it('reads numbers as the text a command receives', () => {
      expect(read(only('Select-Object -First 5 -Skip 10 1.5 -3').commands[0]!)).toEqual(['Select-Object', '-First', '5', '-Skip', '10', '1.5', '-3']);
    });

    it('keeps a parameter and the value attached with a colon as one argument', () => {
      const script = only('Remove-Item -Path:C:\\tmp\\x -Recurse:$false -LiteralPath:"C:\\a b"');
      expect(read(script.commands[0]!)).toEqual(['Remove-Item', '-Path:C:\\tmp\\x', '-Recurse:<$false>', '-LiteralPath:C:\\a b']);
    });

    it('reads a comma list as one argument holding several values', () => {
      const script = only("Remove-Item a, b,'c d' -Recurse");
      const [list, flag] = script.commands[0]!.args;
      expect(show(list!)).toBe('a<,>b<,>c d');
      expect(listItems(list!).map(show)).toEqual(['a', 'b', 'c d']);
      expect(listItems(flag!).map(show)).toEqual(['-Recurse']);
    });

    it('maps the references it knows to parts, with names in lower case', () => {
      const script = only('Get-Item ~ ~\\Documents "$HOME\\x" "$env:USERPROFILE\\y" $PWD $env:TEMP "${env:ProgramFiles(x86)}\\z" $name "$script:Dir\\w"');
      expect(read(script.commands[0]!).slice(1)).toEqual([
        '<~>', '<~>\\Documents', '<$home>\\x', '<$env:userprofile>\\y', '<$pwd>', '<$env:temp>',
        '<$env:programfiles(x86)>\\z', '<$name>', '<$dir>\\w',
      ]);
    });

    it('reads a home reference inside quotes too, since the cmdlet resolves it', () => {
      expect(read(only("Get-Item '~\\x' \"~\"").commands[0]!).slice(1)).toEqual(['<~>\\x', '<~>']);
      // Only at the start, and only before a separator.
      expect(read(only('Get-Item a~b ~x').commands[0]!).slice(1)).toEqual(['a~b', '~x']);
    });

    it('marks pattern characters, quoted or not, because cmdlets expand them either way', () => {
      expect(read(only('Remove-Item *.log "build\\?.obj"').commands[0]!).slice(1)).toEqual(['<*>.log', 'build\\<?>.obj']);
    });

    it('reads a backtick before an ordinary character as that character', () => {
      const script = only('Remove-`Item "C:\\Win`dows" a`*b');
      expect(read(script.commands[0]!)).toEqual(['Remove-Item', 'C:\\Windows', 'a*b']);
    });

    it('reads redirects, with or without a space', () => {
      const script = only('echo hi > out.txt; echo hi >>log.txt; git log 2>$null; build 2>&1 | Out-File all.log; echo x *> everything.log');
      const redirects = script.commands.map(command => command.redirects.map(r => [r.descriptor, r.operator, r.effect, show(r.target)]));
      expect(redirects).toEqual([
        [[null, '>', 'write', 'out.txt']],
        [[null, '>>', 'write', 'log.txt']],
        [[2, '>', 'write', '<$null>']],
        [[2, '>&1', 'duplicate', null]],
        [],
        [[null, '*>', 'write', 'everything.log']],
      ]);
      expect(read(script.commands[1]!)).toEqual(['echo', 'hi']);
    });

    it('keeps a value at the head of a pipeline, with its redirect', () => {
      const script = only('"text" > file.txt; "data" | Set-Content out.txt');
      expect(script.commands[0]).toMatchObject({ name: null, redirects: [{ operator: '>', effect: 'write' }] });
      expect(show(script.commands[0]!.redirects[0]!.target)).toBe('file.txt');
      expect(script.commands.map(read)).toEqual([[null, 'text'], [null, 'data'], ['Set-Content', 'out.txt']]);
    });

    it('follows an assignment of one plain value', () => {
      const script = only('$dir = \'C:\\out\'; $env:FOO = "bar"; $global:n = 3; Remove-Item $dir');
      expect(script.commands.slice(0, 3).map(command => command.assignments.map(a => [a.name, show(a.value)]))).toEqual([
        [['dir', 'C:\\out']], [['env:foo', 'bar']], [['n', '3']],
      ]);
    });

    it('reads the call operator on a name or a quoted path as that command', () => {
      const script = only("& 'C:\\Program Files\\Git\\bin\\git.exe' status; & git log");
      expect(script.commands.map(read)).toEqual([['C:\\Program Files\\Git\\bin\\git.exe', 'status'], ['git', 'log']]);
    });

    it('reads the call operator on a variable as a command named by it', () => {
      expect(read(only('& $tool build').commands[0]!)).toEqual(['<$tool>', 'build']);
    });

    it('reads dot-sourcing as a command named `.` with the file first', () => {
      expect(read(only('. .\\env.ps1 -Verbose').commands[0]!)).toEqual(['.', '.\\env.ps1', '-Verbose']);
    });

    it('marks a background job', () => {
      const script = only('npm test &');
      expect(script.commands[0]!.background).toBe(true);
    });

    it('accepts the dashes and spacing PowerShell accepts', () => {
      // An en dash before a parameter, tabs between words, a non-breaking space.
      expect(read(only('Remove-Item \u2013Recurse\tC:\\x\u00a0y').commands[0]!)).toEqual(['Remove-Item', '-Recurse', 'C:\\x', 'y']);
      // A tab inside quotes is content.
      expect(read(only("echo 'a\tb'").commands[0]!)).toEqual(['echo', 'a\tb']);
    });

    it('skips comments and a backtick line continuation', () => {
      expect(only('Remove-Item x # not y\n<# nor z #> echo a `\n  b').commands.map(read)).toEqual([['Remove-Item', 'x'], ['echo', 'a', 'b']]);
    });
  });

  describe('what is recorded as not understood, with the commands still listed', () => {
    it.each([
      ['a script block', 'Get-ChildItem | ForEach-Object { Remove-Item $_ }', 'unmodelled: a script block'],
      ['a subexpression in a string', 'Remove-Item "$(Get-Location)\\x"', 'unmodelled: a subexpression inside a string'],
      ['a parenthesized command', 'Remove-Item (Join-Path $a b)', 'unmodelled: a parenthesized expression'],
      ['a method call', "[System.IO.File]::Delete('C:\\x')", 'unmodelled: a method call'],
      ['a property access', 'Remove-Item $item.FullName', 'unmodelled: a property access'],
      ['splatting', 'Remove-Item @params', 'unmodelled: splatting (@params)'],
      ['a here-string', "Set-Content x @'\nbody\n'@", 'unmodelled: a here-string'],
      ['the stop-parsing token', 'icacls --% C:\\x /grant u:F', 'unmodelled: the stop-parsing token --%'],
      ['a hashtable', 'New-Object X -Property @{ a = 1 }', 'unmodelled: a hashtable'],
      ['an escape that names a control character', 'Write-Output "a`tb"', 'unmodelled: a string with an escape or expansion that is not read ("a`tb")'],
      ['a number PowerShell rewrites', 'Select-Object -First 1kb', 'unmodelled: a number PowerShell rewrites before passing it on (1kb)'],
      ['an if statement', 'if ($x) { Remove-Item y }', 'unmodelled: an if statement'],
      ['a loop', 'foreach ($f in $files) { Remove-Item $f }', 'unmodelled: a foreach loop'],
      ['a function', 'function f { Remove-Item y }', 'unmodelled: a function definition'],
      ['an assignment to something else', '$a.b = 1', 'unmodelled: an assignment to something other than a simple variable'],
      ['typographic quotes', 'echo \u201chi there\u201d', 'unmodelled: an argument that is not plain text (\u201chi)'],
    ])('%s', (_what, source, expected) => {
      expect(details(source)).toContain(expected);
    });

    it('still lists the commands inside what it does not model, each in a scope that says it may not run', () => {
      const script = parser.parse('Get-ChildItem | ForEach-Object { Remove-Item $_ }; if ($x) { Clear-Content log.txt }; Remove-Item (Get-Item y)');
      const find = (name: string) => script.commands.find(command => show(command.name) === name)!;
      expect(scopeKinds(script, find('Remove-Item'))).toEqual(['function', 'script']);
      expect(scopeKinds(script, find('Clear-Content'))).toEqual(['conditional', 'script']);
      // Parentheses run in the enclosing scope: a `cd` inside stays in effect.
      expect(scopeKinds(script, find('Get-Item'))).toEqual(['group', 'script']);
      expect(named(script).map(command => show(command.name))).toEqual(
        ['Get-ChildItem', 'Remove-Item', 'ForEach-Object', 'Clear-Content', 'Get-Item', 'Remove-Item'],
      );
    });

    it('does not follow an assignment it cannot read, and forgets the variable', () => {
      const script = parser.parse('$x = Get-Location; $y += "a"; $z = 1, 2');
      const assigned = script.commands.flatMap(command => command.assignments.map(a => [a.name, a.value]));
      expect(assigned).toEqual([['x', null], ['y', null], ['z', null]]);
      expect(named(script).map(read)).toEqual([['Get-Location']]);
    });

    it('forgets a variable used where it may be changed', () => {
      const script = parser.parse("$f = 'a'; foreach ($f in $list) { }; Remove-Item $f");
      const last = script.commands.flatMap(command => command.assignments).filter(a => a.name === 'f').at(-1);
      expect(last?.value).toBeNull();
    });

    it('treats a grammar error as not understood, never as nothing found', () => {
      for (const source of ['Remove-Item "unterminated', 'git status &&', 'Remove-Item [a-z].txt', 'if (']) {
        expect(parser.parse(source).uncertain.map(u => u.reason), source).toContain('syntax-error');
      }
    });

    it('reads what it can around a grammar error, as a guess', () => {
      // The grammar cannot parse a variable directly followed by a path.
      const bare = parser.parse('Remove-Item $HOME\\Documents -Recurse');
      expect(bare.uncertain).not.toEqual([]);
      expect(named(bare).map(read)).toEqual([['Remove-Item', '<$home>\\Documents', '-Recurse']]);
      // Nor a quoted string followed by a comma.
      const list = parser.parse("Remove-Item 'a b', dist -Recurse; echo next");
      expect(named(list).map(read)).toEqual([['Remove-Item', 'a b<,>dist', '-Recurse'], ['echo', 'next']]);
      const open = parser.parse('Remove-Item x; echo "unterminated');
      expect(named(open).map(command => show(command.name))).toEqual(['Remove-Item', 'echo']);
    });

    it('does not trust a token the grammar split in two', () => {
      // `echo a`<newline>b`: the grammar ends the argument at the backtick.
      expect(details('echo a`\n b')).toEqual(['unmodelled: an argument that is not plain text (a`)']);
      expect(details('Set-Content C:\\Program` Files\\x y')).toContain('unmodelled: an argument that is not plain text (C:\\Program`)');
    });

    it('does not accept a tree that leaves part of the text unaccounted for', () => {
      // Every grammar tree seen so far that drops text also reports an error.
      // The reader does not rely on that: a tree with no error whose nodes do
      // not cover the source is still not a full reading. A stand-in tree
      // shows it, one that covers only the first command.
      const source = 'echo a; Remove-Item C:\\x';
      const token = (type: string, startIndex: number, endIndex: number, children: unknown[] = []) => ({
        type, startIndex, endIndex, children, text: source.slice(startIndex, endIndex),
        isNamed: true, isMissing: false, hasError: false,
      });
      const real = parser.parse('echo a');
      expect(real.uncertain).toEqual([]);
      const tree = token('program', 0, source.length, [token('comment', 0, 6)]);
      const script: ParsedScript = { commands: [], scopes: [], uncertain: [] };
      readPowerShellSyntax(tree as never, source, script, 'script', null);
      expect(script.uncertain).toEqual([
        { reason: 'unmodelled', detail: 'text the parser did not account for (; Remove-Item C:\\x)' },
      ]);
    });

    it('gives up on a command that is too long', () => {
      expect(parser.parse(`echo ${'a'.repeat(200)}`, { maxLength: 100 }).uncertain.map(u => u.reason)).toContain('too-long');
    });
  });

  describe('text handed to another interpreter', () => {
    const nested = (source: string) => {
      const script = parser.parse(source);
      return {
        script,
        inner: script.commands.filter(command => script.scopes[command.scope]!.kind === 'nested-script').map(read),
        reasons: script.uncertain.map(u => u.reason),
      };
    };

    it.each([
      ['powershell -Command "Remove-Item C:\\x -Recurse"', [['Remove-Item', 'C:\\x', '-Recurse']]],
      ["pwsh -NoProfile -c 'Remove-Item C:\\x'", [['Remove-Item', 'C:\\x']]],
      ['powershell "Remove-Item C:\\x"', [['Remove-Item', 'C:\\x']]],
      ['iex "Remove-Item C:\\x"', [['Remove-Item', 'C:\\x']]],
      ["Invoke-Expression 'Remove-Item C:\\x'", [['Remove-Item', 'C:\\x']]],
      ['cmd /c "rd /s /q C:\\x"', [['rd', '/s', '/q', 'C:\\x']]],
      ['cmd.exe /d /c rd /s /q C:\\x', [['rd', '/s', '/q', 'C:\\x']]],
      [`powershell -EncodedCommand ${Buffer.from('Remove-Item C:\\x', 'utf16le').toString('base64')}`, [['Remove-Item', 'C:\\x']]],
    ])('reads the script in %s', (source, expected) => {
      const { inner, reasons } = nested(source);
      expect(inner).toEqual(expected);
      expect(reasons).toEqual([]);
    });

    it('reads cmd text with the cmd reader: operators, quotes, variables and redirects', () => {
      const { script, inner } = nested('cmd /c "cd /d C:\\work && del /q *.tmp & echo %USERPROFILE% > out.txt"');
      expect(inner).toEqual([['cd', '/d', 'C:\\work'], ['del', '/q', '<*>.tmp'], ['echo', '<$env:userprofile>']]);
      expect(script.commands.at(-1)!.redirects.map(r => show(r.target))).toEqual(['out.txt']);
      expect(script.commands.slice(1).map(command => command.connector)).toEqual([null, '&&', ';']);
    });

    it('reads the command inside cmd `if` and `for`, and a switch written against the name', () => {
      expect(nested('cmd /c "if exist build rd/s/q build"').inner.at(-1)).toEqual(['rd', '/s', '/q', 'build']);
      expect(nested('cmd /c "for /d %i in (C:\\Users\\*) do rd /s /q %i"').inner.at(-1)).toEqual(['rd', '/s', '/q', 'C:\\Users\\<*>']);
    });

    it('reads what Start-Process launches', () => {
      const { inner } = nested("Start-Process cmd -ArgumentList '/c', 'rd /s /q C:\\x'");
      expect(inner.at(-1)).toEqual(['rd', '/s', '/q', 'C:\\x']);
    });

    it('starts a nested script in the directory its launcher names', () => {
      const { inner } = nested("pwsh -WorkingDirectory C:\\Windows -c 'Remove-Item x'");
      expect(inner).toEqual([['Set-Location', '-LiteralPath', 'C:\\Windows'], ['Remove-Item', 'x']]);
    });

    it.each([
      ['a variable', 'iex $text'],
      ['a command result', 'Invoke-Expression (Get-Content x.ps1 -Raw)'],
      ['a pipe', 'Get-Content x.ps1 | iex'],
      ['a pipe into a shell', 'Get-Content x.ps1 | powershell -Command -'],
      ['text built with a variable', 'powershell -Command "Remove-Item $target"'],
      ['an encoded command that does not decode', 'powershell -enc !!!!'],
      ['the call operator on a script block', '& { Remove-Item x }'],
      ['the call operator on an expression', '& ([scriptblock]::Create($text))'],
      ['a POSIX shell', 'bash -c "rm -rf /"'],
      ['WSL', 'wsl rm -rf /'],
    ])('records %s as a script it cannot read', (_what, source) => {
      expect(nested(source).reasons).toContain('dynamic-script');
    });

    it('does not flag a script on disk, or a launcher that only opens a program', () => {
      expect(nested('powershell -File build.ps1').reasons).toEqual([]);
      expect(nested('Start-Process notepad').reasons).toEqual([]);
    });

    it('reads the command sudo runs, and says so when an option changes how', () => {
      const script = parser.parse('sudo Remove-Item C:\\x');
      expect(show(script.commands[0]!.wrapped!.name)).toBe('Remove-Item');
      expect(script.commands[0]!.wrapped!.via).toEqual(['sudo']);
      expect(parser.parse('gsudo --direct Remove-Item C:\\x').uncertain.map(u => u.reason)).toEqual(['wrapper-options']);
    });

    it('stops at a nesting limit', () => {
      let source = 'Remove-Item x';
      for (let depth = 0; depth < 8; depth++) source = `powershell -Command '${source.replace(/'/g, "''")}'`;
      expect(parser.parse(source).uncertain.map(u => u.detail)).toContain('scripts nested too deeply');
    });
  });

  it('gives every command a source and a literal value where one exists', () => {
    const script = only('Remove-Item C:\\x');
    expect(script.commands[0]!.source).toBe('Remove-Item C:\\x');
    expect(plainValue(script.commands[0]!.args[0]!)).toBe('C:\\x');
  });
});
