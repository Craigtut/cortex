import { describe, expect, it, vi } from 'vitest';
import { runSafetyChecks } from '../../../src/tools/bash/safety.js';

// Fixtures are inputs to the preflight decision only. A future dependency
// that tries to launch a child process must fail before it can use a fixture.
vi.mock('node:child_process', () => ({}));

const workspace = process.cwd();

describe.skipIf(process.platform === 'win32')('Unix Bash preflight ordering', () => {
  const quotedSearch = String.raw`grep -n "\"typecheck\|\"test" package.json`;

  it.each([
    ['catastrophic', 'rm -rf /'],
    ['write_path', 'echo hello > ../outside.txt'],
    ['obfuscation', quotedSearch + String.raw` && echo a\|b`],
    ['obfuscation', String.raw`echo $(echo a\|b)`],
    ['obfuscation', String.raw`grep "unterminated\|pattern`],
  ])('stops at %s before consulting the classifier', async (layer, command) => {
    const utilityComplete = vi.fn(async () => '{"decision":"allow"}');
    const decision = await runSafetyChecks(command, workspace, workspace, { isAutoApprove: true, utilityComplete });
    expect(decision).toMatchObject({ allowed: false, layer });
    expect(utilityComplete).not.toHaveBeenCalled();
  });

  it('requires a classifier for an otherwise eligible auto-approved search', async () => {
    const decision = await runSafetyChecks(quotedSearch, workspace, workspace, { isAutoApprove: true });
    expect(decision).toMatchObject({ allowed: false, layer: 'classifier' });
  });

  it.each(['allow', 'block'] as const)('lets the classifier %s a literal quoted search', async (verdict) => {
    const utilityComplete = vi.fn(async () => JSON.stringify({ decision: verdict, reason: 'fixture' }));
    const decision = await runSafetyChecks(quotedSearch, workspace, workspace, { isAutoApprove: true, utilityComplete });
    expect(utilityComplete).toHaveBeenCalledOnce();
    expect(decision.allowed).toBe(verdict === 'allow');
    if (verdict === 'block') expect(decision.layer).toBe('classifier');
  });
});
