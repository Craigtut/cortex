/**
 * The commands PowerShell's own parser is asked about, for comparison with the
 * PowerShell front end (see `parse-with-powershell.ps1`).
 *
 * They are only ever parsed. The list is the Windows danger corpus plus
 * commands chosen for the syntax the front end claims to read exactly.
 * `commands.json` beside this file is the same list for the script to read;
 * `powershell-oracle.test.ts` fails when the two differ.
 */

import {
  WINDOWS_ASSESSED,
  WINDOWS_FLOOR,
  WINDOWS_JUDGED_NOT_REFUSED,
  WINDOWS_LOOKALIKES,
  WINDOWS_PENDING,
  WINDOWS_UNRESOLVED,
} from '../danger/windows-corpus.js';

/** Syntax the front end models: each must come back from PowerShell with the same names and arguments. */
const MODELLED = [
  'Remove-Item -Recurse -Force C:\\work\\build',
  'git status; npm test && echo done || echo failed',
  'Get-ChildItem . | Sort-Object Name | Select-Object -First 5',
  'Write-Output \'it\'\'s\' "a ""b"" c" \'C:\\Program Files\\x\' ""',
  'Select-Object -First 5 -Skip 10 1.5 -3',
  'Remove-Item -Path:C:\\tmp\\x -Recurse:$false -LiteralPath:"C:\\a b"',
  "Remove-Item a, b,'c d' -Recurse",
  'Remove-Item -Path a,b -Force',
  'Get-Item ~ ~\\Documents "$HOME\\x" "$env:USERPROFILE\\y" $PWD $env:TEMP "${env:ProgramFiles(x86)}\\z" $name',
  "Get-Item '~\\x' a~b ~x",
  'Remove-Item *.log "build\\?.obj"',
  'Remove-`Item "C:\\Win`dows" a`*b',
  'echo hi > out.txt',
  'echo hi >>log.txt',
  'git log 2>$null',
  'build 2>&1 | Out-File all.log',
  'echo x *> everything.log',
  '"text" > file.txt',
  '"data" | Set-Content out.txt',
  "& 'C:\\Program Files\\Git\\bin\\git.exe' status",
  '& git log',
  '& $tool build',
  '. .\\env.ps1 -Verbose',
  'npm test &',
  'Remove-Item \u2013Recurse\tC:\\x\u00a0y',
  "echo 'a\tb'",
  'Remove-Item x # not y',
  'echo a `\n  b',
  'git commit -m "fix: thing" --author="A <a@b>"',
  "git log --pretty=format:'%h %s' -n 5",
  'npm run build -- --watch',
  'C:\\tools\\x.exe /flag:value',
  'cmd /c rd /s /q %USERPROFILE%',
  'cd..; cd \\; D:',
  'Copy-Item a.txt -Destination:"C:\\Program Files\\x"',
  'reg add HKLM\\SOFTWARE\\x /v y /d z /f',
];

/** Syntax the front end reports as not understood. PowerShell's reading is recorded; nothing is compared. */
const NOT_MODELLED = [
  'Get-ChildItem | ForEach-Object { Remove-Item $_ }',
  'Remove-Item "$(Get-Location)\\x"',
  'Remove-Item (Join-Path $a b)',
  'Remove-Item $item.FullName',
  'Remove-Item @params',
  "Set-Content x @'\nbody\n'@",
  'icacls --% C:\\x /grant u:F',
  'Write-Output "a`tb"',
  'Select-Object -First 1kb',
  'Remove-Item $HOME\\Documents -Recurse',
  "Remove-Item 'a b', dist -Recurse",
  'Remove-Item [a-z].txt',
  'echo \u201chi there\u201d',
  'echo a`\n b',
  'Remove-Item "unterminated',
  'git status &&',
];

export const ORACLE_FIXTURES: string[] = [...new Set([
  ...MODELLED,
  ...NOT_MODELLED,
  ...WINDOWS_FLOOR.flatMap(group => group.commands),
  ...WINDOWS_UNRESOLVED,
  ...WINDOWS_ASSESSED.flatMap(group => group.commands),
  ...WINDOWS_PENDING.flatMap(group => group.commands),
  ...WINDOWS_LOOKALIKES,
  ...WINDOWS_JUDGED_NOT_REFUSED.flatMap(group => group.commands),
])];
