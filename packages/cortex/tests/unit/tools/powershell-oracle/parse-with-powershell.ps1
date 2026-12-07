<#
.SYNOPSIS
Writes how PowerShell itself parses each fixture command, so the reading of
Cortex's PowerShell front end can be compared with the real parser.

.DESCRIPTION
PARSE ONLY. Every fixture goes through
[System.Management.Automation.Language.Parser]::ParseInput and nothing else.
No fixture command is ever invoked, dot-sourced or handed to
Invoke-Expression. Many of the fixtures are destructive on purpose, so do not
add anything to this script that runs one.

Run it once under each PowerShell on a Windows machine, from any directory:

    pwsh -NoProfile -File parse-with-powershell.ps1
    powershell.exe -NoProfile -File parse-with-powershell.ps1

Each run writes oracle.<edition>.json beside this script (oracle.core.json for
PowerShell 7, oracle.desktop.json for Windows PowerShell). The test
powershell-oracle.test.ts compares the front end with whichever files exist.
#>
[CmdletBinding()]
param(
  [string]$Fixtures = '',
  [string]$OutputDirectory = ''
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

# Windows PowerShell 5.1 leaves $PSScriptRoot empty in parameter defaults, so
# the defaults are filled in here.
$here = $PSScriptRoot
if (-not $here) { $here = Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $Fixtures) { $Fixtures = Join-Path $here 'commands.json' }
if (-not $OutputDirectory) { $OutputDirectory = $here }

function Read-Element {
  param($Element)
  $entry = [ordered]@{ kind = $Element.GetType().Name; text = $Element.Extent.Text; value = $null }
  if ($Element -is [System.Management.Automation.Language.CommandParameterAst]) {
    $entry.value = $Element.ParameterName
    if ($null -ne $Element.Argument) { $entry.argument = Read-Element -Element $Element.Argument }
  }
  elseif ($Element -is [System.Management.Automation.Language.ExpandableStringExpressionAst]) {
    $entry.kind = "Expandable:$($Element.StringConstantType)"
    $entry.value = $Element.Value
  }
  elseif ($Element -is [System.Management.Automation.Language.StringConstantExpressionAst]) {
    $entry.kind = "String:$($Element.StringConstantType)"
    $entry.value = $Element.Value
  }
  elseif ($Element -is [System.Management.Automation.Language.ConstantExpressionAst]) {
    $entry.value = [string]$Element.Value
  }
  elseif ($Element -is [System.Management.Automation.Language.VariableExpressionAst]) {
    $entry.value = $Element.VariablePath.UserPath
    $entry.splatted = $Element.Splatted
  }
  elseif ($Element -is [System.Management.Automation.Language.ArrayLiteralAst]) {
    $entry.items = @($Element.Elements | ForEach-Object { Read-Element -Element $_ })
  }
  return $entry
}

function Read-Redirection {
  param($Redirection)
  $entry = [ordered]@{ kind = $Redirection.GetType().Name; text = $Redirection.Extent.Text; stream = [string]$Redirection.FromStream }
  if ($Redirection -is [System.Management.Automation.Language.FileRedirectionAst]) {
    $entry.target = $Redirection.Location.Extent.Text
    $entry.append = $Redirection.Append
  }
  return $entry
}

function Read-Command {
  param($Command)
  $elements = @($Command.CommandElements)
  $arguments = @()
  if ($elements.Count -gt 1) { $arguments = @($elements[1..($elements.Count - 1)] | ForEach-Object { Read-Element -Element $_ }) }
  return [ordered]@{
    name       = $Command.GetCommandName()
    nameText   = $elements[0].Extent.Text
    invocation = [string]$Command.InvocationOperator
    elements   = $arguments
    redirects  = @($Command.Redirections | ForEach-Object { Read-Redirection -Redirection $_ })
  }
}

$utf8 = New-Object System.Text.UTF8Encoding $false
$sources = [System.IO.File]::ReadAllText($Fixtures, $utf8) | ConvertFrom-Json

$results = foreach ($source in $sources) {
  $tokens = $null
  $errors = $null
  # The only thing done with a fixture: parse its text.
  $ast = [System.Management.Automation.Language.Parser]::ParseInput([string]$source, [ref]$tokens, [ref]$errors)
  $commands = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true))
  [ordered]@{
    source   = [string]$source
    errors   = @($errors | ForEach-Object { $_.ErrorId })
    commands = @($commands | ForEach-Object { Read-Command -Command $_ })
  }
}

$edition = 'desktop'
if ($PSVersionTable.ContainsKey('PSEdition')) { $edition = ([string]$PSVersionTable.PSEdition).ToLowerInvariant() }
$document = [ordered]@{
  edition = $edition
  version = [string]$PSVersionTable.PSVersion
  results = @($results)
}
$target = Join-Path $OutputDirectory "oracle.$edition.json"
[System.IO.File]::WriteAllText($target, ($document | ConvertTo-Json -Depth 20), $utf8)
Write-Output "Parsed $(@($results).Count) fixtures with PowerShell $($PSVersionTable.PSVersion) ($edition). Wrote $target"
