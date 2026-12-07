import { describe, expect, it } from 'vitest';
import type { SandboxStatus } from '@animus-labs/cortex';
import { execPermissionMode, interactivePermissionMode, sandboxFullyEnforcing } from '../../src/permissions/starting-mode.js';

function status(filesystem: SandboxStatus['filesystem'], network: SandboxStatus['network']): SandboxStatus {
  return { filesystem, network } as SandboxStatus;
}

const enforcing = status('enforced', 'enforced');

describe('interactivePermissionMode', () => {
  it('is auto with no flag and no configured default', () => {
    expect(interactivePermissionMode(undefined, null)).toBe('auto');
  });

  it('takes the configured default over auto, and the flag over both', () => {
    expect(interactivePermissionMode(undefined, 'ask')).toBe('ask');
    expect(interactivePermissionMode('auto', 'ask')).toBe('auto');
    expect(interactivePermissionMode('bypass', 'ask')).toBe('bypass');
  });
});

describe('execPermissionMode', () => {
  it('is auto when the sandbox fully contains commands', () => {
    expect(execPermissionMode(undefined, null, enforcing)).toBe('auto');
  });

  it('is ask when the sandbox is off or degraded on either axis', () => {
    expect(execPermissionMode(undefined, null, undefined)).toBe('ask');
    expect(execPermissionMode(undefined, null, status('enforced', 'none'))).toBe('ask');
    expect(execPermissionMode(undefined, null, status('none', 'enforced'))).toBe('ask');
  });

  it('does not let a configured auto lift the sandbox condition', () => {
    expect(execPermissionMode(undefined, 'auto', enforcing)).toBe('auto');
    expect(execPermissionMode(undefined, 'auto', undefined)).toBe('ask');
  });

  it('honours a configured ask even with the sandbox enforcing', () => {
    expect(execPermissionMode(undefined, 'ask', enforcing)).toBe('ask');
  });

  it('takes the flag over everything', () => {
    expect(execPermissionMode('auto', 'ask', undefined)).toBe('auto');
    expect(execPermissionMode('bypass', null, undefined)).toBe('bypass');
    expect(execPermissionMode('ask', null, enforcing)).toBe('ask');
  });
});

describe('sandboxFullyEnforcing', () => {
  it('needs both filesystem and network enforced', () => {
    expect(sandboxFullyEnforcing(enforcing)).toBe(true);
    expect(sandboxFullyEnforcing(status('enforced', 'none'))).toBe(false);
    expect(sandboxFullyEnforcing(undefined)).toBe(false);
  });
});
