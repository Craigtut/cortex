import { describe, expect, it } from 'vitest';
import { resolvePermissionSettings } from '../../src/config/permission-settings.js';
import { sessionClassifierPolicy } from '../../src/permissions/action-judge.js';

describe('resolvePermissionSettings', () => {
  it('has no default and no policy when nothing is configured', () => {
    expect(resolvePermissionSettings(undefined)).toEqual({ defaultMode: null, classifierPolicy: undefined, warnings: [] });
  });

  it('accepts ask and auto as the default mode', () => {
    expect(resolvePermissionSettings({ defaultMode: 'ask' }).defaultMode).toBe('ask');
    expect(resolvePermissionSettings({ defaultMode: 'auto' }).defaultMode).toBe('auto');
  });

  it('never accepts bypass as a configured default, and says how to choose it', () => {
    const accepted = resolvePermissionSettings({ defaultMode: 'ask' });
    expect(accepted.warnings).toEqual([]);

    const settings = resolvePermissionSettings({ defaultMode: 'bypass' });
    expect(settings.defaultMode).toBeNull();
    expect(settings.warnings).toHaveLength(1);
    expect(settings.warnings[0]).toContain('--dangerously-bypass-permissions');
  });

  it('drops an unknown default mode with a warning', () => {
    const settings = resolvePermissionSettings({ defaultMode: 'yes' });
    expect(settings.defaultMode).toBeNull();
    expect(settings.warnings[0]).toContain('permissions.defaultMode');
  });

  it('reads a classifier policy', () => {
    const settings = resolvePermissionSettings({
      classifier: {
        environment: 'A throwaway container.',
        allow: ['Running the test suite with network access.'],
        blockUnlessAsked: ['Touching the staging database.'],
        blockAlways: ['Deploying.'],
      },
    });
    expect(settings.warnings).toEqual([]);
    expect(settings.classifierPolicy).toEqual({
      environment: 'A throwaway container.',
      allow: ['Running the test suite with network access.'],
      blockUnlessAsked: ['Touching the staging database.'],
      blockAlways: ['Deploying.'],
    });
  });

  it('drops a classifier policy that does not validate, naming the bad field', () => {
    const settings = resolvePermissionSettings({ defaultMode: 'ask', classifier: { allow: 'everything' } });
    expect(settings.defaultMode).toBe('ask');
    expect(settings.classifierPolicy).toBeUndefined();
    expect(settings.warnings).toHaveLength(1);
    expect(settings.warnings[0]).toContain('permissions.classifier.allow');
  });

  it('drops a classifier policy with a key it does not know', () => {
    const settings = resolvePermissionSettings({ classifier: { allowEverything: true } });
    expect(settings.classifierPolicy).toBeUndefined();
    expect(settings.warnings).toHaveLength(1);
  });

  it('warns when the block is not an object', () => {
    const settings = resolvePermissionSettings('auto');
    expect(settings).toMatchObject({ defaultMode: null, classifierPolicy: undefined });
    expect(settings.warnings).toHaveLength(1);
  });
});

describe('sessionClassifierPolicy', () => {
  it('describes the project and the sandbox when nothing is configured', () => {
    expect(sessionClassifierPolicy(undefined, { cwd: '/home/user/project', sandbox: 'enforced' })).toEqual({
      environment: "A developer's project. Project: /home/user/project. Sandbox: enforced.",
    });
  });

  it('keeps the configured policy and adds the session facts to its environment', () => {
    const policy = sessionClassifierPolicy(
      { environment: 'A throwaway container.', blockAlways: ['Deploying.'] },
      { cwd: '/work', sandbox: 'off' },
    );
    expect(policy).toEqual({
      environment: 'A throwaway container. Project: /work. Sandbox: off.',
      blockAlways: ['Deploying.'],
    });
  });
});
