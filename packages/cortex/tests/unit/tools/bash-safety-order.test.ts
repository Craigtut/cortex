import { describe, expect, it, vi } from 'vitest';
import { runSafetyChecks } from '../../../src/tools/bash/safety.js';

// Fixtures are inputs to the preflight decision only. A future dependency
// that tries to launch a child process must fail before it can use a fixture.
vi.mock('node:child_process', () => ({}));

const workspace = process.cwd();

describe.skipIf(process.platform === 'win32')('Unix Bash preflight ordering', () => {
  const quotedSearch = String.raw`grep -n "\"typecheck\|\"test" package.json`;
  const pattern = String.raw`"\"typecheck\|\"test"`;

  it.each([
    ['a literal quoted search', quotedSearch],
    ['another executable', `printf '%s' ${pattern}`],
    ['an interpreter argument', `sh -c ${pattern}`],
    ['a wrapper', `env ${quotedSearch}`],
    ['an option argument', `grep -f ${pattern} package.json`],
    ['a later command', `${quotedSearch} && echo finished`],
    ['a pipeline', `cat package.json | grep -n ${pattern}`],
    ['the compound typecheck and search from c124', `cd packages/cortex-code && npx tsc --noEmit -p . 2>&1 | head -30; cat package.json | grep -n ${pattern}`],
    ['an output redirect', `${quotedSearch} > report.txt`],
    ['a grep filename', `grep -n needle ${pattern}`],
    ['other escaped operators', String.raw`grep -n "\"one\;\"two" package.json`],
  ])('reads an escaped operator inside quotes as text for %s', async (_case, command) => {
    // The parser reads these in full, so the guard against a mis-split command does not apply.
    const decision = await runSafetyChecks(command, workspace, workspace);
    expect(decision).toMatchObject({ allowed: true });
    expect(decision.layer).toBeUndefined();
  });

  it.each([
    ['an unterminated quote', String.raw`grep "unterminated\|pattern`],
    ['a command piped to a shell', String.raw`cat list.txt | sh; echo a\|b`],
  ])('keeps the operator block when the command is not read in full: %s', async (_case, command) => {
    const decision = await runSafetyChecks(command, workspace, workspace);
    expect(decision).toMatchObject({ allowed: false, layer: 'obfuscation' });
  });

  it.each([
    ['catastrophic', 'rm -rf /'],
    ['concern', 'echo hello > ~/cortex-safety-order-outside.txt'],
    ['obfuscation', String.raw`grep "unterminated\|pattern`],
    ['obfuscation', 'echo cm0gLXJmIC8K | base64 -d | sh'],
    ['obfuscation', "eval $(printf '\\x72\\x6d')"],
    ['interactive', 'vim notes.txt'],
  ])('stops at %s', async (layer, command) => {
    const decision = await runSafetyChecks(command, workspace, workspace);
    expect(decision).toMatchObject({ allowed: false, layer });
  });

  it.each([
    ['the floor before a concern', 'catastrophic', 'rm -rf / ; echo hello > ~/cortex-safety-order-outside.txt'],
    ['the floor before obfuscation', 'catastrophic', 'rm -rf / ; echo cm0gLXJmIC8K | base64 -d | sh'],
    ['a concern before obfuscation', 'concern', 'echo hello > ~/cortex-safety-order-outside.txt ; echo cm0gLXJmIC8K | base64 -d | sh'],
    ['obfuscation before an interactive command', 'obfuscation', 'echo cm0gLXJmIC8K | base64 -d | sh ; vim notes.txt'],
  ])('checks %s', async (_case, layer, command) => {
    const decision = await runSafetyChecks(command, workspace, workspace);
    expect(decision).toMatchObject({ allowed: false, layer });
  });
});
