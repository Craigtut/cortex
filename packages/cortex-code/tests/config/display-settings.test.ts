import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveDisplaySettings, DEFAULT_DISPLAY_SETTINGS } from '../../src/config/display-settings.js';
import { UserConfigStore, UserConfigFileError } from '../../src/config/user-config-store.js';
import { loadConfig } from '../../src/config/config.js';

describe('resolveDisplaySettings', () => {
  it('defaults to fullscreen with an auto scrollbar and copy on select', () => {
    expect(resolveDisplaySettings(undefined)).toEqual({ mode: 'fullscreen', scrollbar: 'auto', copyOnSelect: true });
  });

  it('takes the configured values', () => {
    expect(resolveDisplaySettings({ mode: 'inline', scrollbar: 'hidden', copyOnSelect: false }))
      .toEqual({ mode: 'inline', scrollbar: 'hidden', copyOnSelect: false });
  });

  it('lets the session flag override the configured mode in either direction', () => {
    expect(resolveDisplaySettings({ mode: 'inline' }, 'fullscreen').mode).toBe('fullscreen');
    expect(resolveDisplaySettings({ mode: 'fullscreen' }, 'inline').mode).toBe('inline');
  });

  it('falls back to defaults for unrecognized hand-edited values instead of failing', () => {
    const configured = { mode: 'full', scrollbar: 'sometimes', copyOnSelect: 'yes' } as never;
    expect(resolveDisplaySettings(configured)).toEqual(DEFAULT_DISPLAY_SETTINGS);
  });
});

describe('UserConfigStore', () => {
  let dir = '';
  let file = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-usercfg-'));
    file = path.join(dir, 'nested', 'config.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates the file when there is none', async () => {
    await new UserConfigStore(file).set('display', { mode: 'inline' });
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ display: { mode: 'inline' } });
  });

  it('sets one key and keeps every other key as the user wrote it', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ defaultModel: 'm', terminalTitle: 'off', display: { mode: 'inline' } }));

    await new UserConfigStore(file).set('display', { mode: 'fullscreen', scrollbar: 'always', copyOnSelect: true });

    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
      defaultModel: 'm',
      terminalTitle: 'off',
      display: { mode: 'fullscreen', scrollbar: 'always', copyOnSelect: true },
    });
  });

  it('refuses to overwrite a file it cannot parse', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ "defaultModel": "m", oops');

    await expect(new UserConfigStore(file).set('display', { mode: 'inline' })).rejects.toBeInstanceOf(UserConfigFileError);
    expect(fs.readFileSync(file, 'utf-8')).toBe('{ "defaultModel": "m", oops');
  });

  it('serializes concurrent writes so neither key is lost', async () => {
    const store = new UserConfigStore(file);
    await Promise.all([store.set('display', { mode: 'inline' }), store.set('terminalTitle', 'static')]);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ display: { mode: 'inline' }, terminalTitle: 'static' });
  });
});

describe('loadConfig display scope', () => {
  let cwd = '';

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-cfgdisplay-'));
    fs.mkdirSync(path.join(cwd, '.cortex'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('ignores a project-level display block, which would override /settings', async () => {
    fs.writeFileSync(
      path.join(cwd, '.cortex', 'config.json'),
      JSON.stringify({ defaultModel: 'project-model', display: { scrollbar: 'project-marker' } }),
    );

    const config = await loadConfig(cwd);

    // Positive precondition: the project file was read.
    expect(config.defaultModel).toBe('project-model');
    expect(config.display?.scrollbar).not.toBe('project-marker');
  });
});
