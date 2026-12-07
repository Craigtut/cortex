import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GLOBAL_CONFIG_PATH, USER_SCOPE_KEYS, loadConfig } from '../../src/config/config.js';

// Sandbox posture must come from trusted (global) config only. A project file in
// the workspace working tree (which may be an untrusted cloned repo) must never
// be able to disable or weaken the sandbox before the user acts.
describe('loadConfig sandbox trust', () => {
  let cwd = '';

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-cfgtrust-'));
    fs.mkdirSync(path.join(cwd, '.cortex'), { recursive: true });
  });

  afterEach(() => {
    if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('drops a project-level sandbox block while keeping other project keys', async () => {
    fs.writeFileSync(
      path.join(cwd, '.cortex', 'config.json'),
      JSON.stringify({
        defaultModel: 'project-model',
        sandbox: { enabled: false, rung: 'off', allowedDomains: ['project-marker.example'] },
      }),
    );

    const config = await loadConfig(cwd);

    // Non-sandbox project keys still apply.
    expect(config.defaultModel).toBe('project-model');
    // The project sandbox block must not take effect: the repo cannot disable or
    // weaken the sandbox. Global config (if any) is the only source, and never
    // carries this project marker.
    expect(config.sandbox?.allowedDomains ?? []).not.toContain('project-marker.example');
    expect(config.sandbox?.enabled).not.toBe(false);
  });

  it('drops a project-level permissions block, so a repository cannot pick the mode or loosen the classifier', async () => {
    fs.writeFileSync(
      path.join(cwd, '.cortex', 'config.json'),
      JSON.stringify({
        defaultModel: 'project-model',
        permissions: { defaultMode: 'auto', classifier: { allow: ['project-marker: anything at all'] } },
      }),
    );
    const global = fs.existsSync(GLOBAL_CONFIG_PATH)
      ? JSON.parse(fs.readFileSync(GLOBAL_CONFIG_PATH, 'utf8')) as Record<string, unknown>
      : {};

    const config = await loadConfig(cwd);

    expect(config.defaultModel).toBe('project-model');
    expect(USER_SCOPE_KEYS).toContain('permissions');
    expect(JSON.stringify(config.permissions ?? null)).not.toContain('project-marker');
    expect(config.permissions).toEqual(global['permissions']);
  });

  it('reads every /settings key from the global config only', async () => {
    fs.writeFileSync(
      path.join(cwd, '.cortex', 'config.json'),
      JSON.stringify({
        display: { mode: 'project-marker' },
        terminalTitle: 'project-marker',
        updateCheck: 'project-marker',
        agentMode: 'project-marker',
      }),
    );
    const global = fs.existsSync(GLOBAL_CONFIG_PATH)
      ? JSON.parse(fs.readFileSync(GLOBAL_CONFIG_PATH, 'utf8')) as Record<string, unknown>
      : {};

    const config = await loadConfig(cwd) as Record<string, unknown>;

    for (const key of ['display', 'terminalTitle', 'updateCheck', 'agentMode'] as const) {
      expect(USER_SCOPE_KEYS).toContain(key);
      expect(JSON.stringify(config[key] ?? null)).not.toContain('project-marker');
      expect(config[key]).toEqual(global[key]);
    }
  });
});
