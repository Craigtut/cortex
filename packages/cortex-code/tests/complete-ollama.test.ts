import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runComplete } from '../src/complete.js';
import { CredentialStore } from '../src/config/credentials.js';
import * as config from '../src/config/config.js';
import { ollamaServer } from '../../cortex/tests/helpers/ollama.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('standalone native Ollama completion', () => {
  it('uses native schema output with the same runtime preferences as sessions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cortex-ollama-schema-'));
    try {
      const path = join(dir, 'schema.json');
      await writeFile(path, JSON.stringify({ type: 'object', properties: { answer: { type: 'number' } }, required: ['answer'] }));
      const server = ollamaServer();
      server.replies.push([{ message: { content: '{"answer":42}' }, done: true }]);
      vi.stubGlobal('fetch', server.fetch);
      vi.spyOn(config, 'loadConfig').mockResolvedValue({ contextWindowLimit: 8192, ollama: { keepAlive: '30m' } });
      vi.spyOn(CredentialStore.prototype, 'getDefaults').mockResolvedValue({ provider: 'ollama', model: 'test' });
      vi.spyOn(CredentialStore.prototype, 'getProvider').mockResolvedValue(null);
      vi.spyOn(CredentialStore.prototype, 'getDefaultUtilityModel').mockResolvedValue(null);
      const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      await runComplete(['--schema', path, 'Answer'], { version: 'test' });
      expect(write).toHaveBeenCalledWith('{"answer":42}\n');
      expect(server.requests.at(-1)?.body).toMatchObject({ format: { type: 'object' }, keep_alive: '30m', options: { num_ctx: 8192 } });
      expect(server.requests.at(-1)?.body).not.toHaveProperty('tools');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('cortex complete --usage-file', () => {
  it('records the provider, model and tokens of the call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cortex-complete-usage-'));
    try {
      const usageFile = join(dir, 'usage.json');
      const server = ollamaServer();
      server.replies.push([{ message: { content: 'ALLOW' }, done: true, prompt_eval_count: 12, eval_count: 3 }]);
      vi.stubGlobal('fetch', server.fetch);
      vi.spyOn(config, 'loadConfig').mockResolvedValue({ contextWindowLimit: 8192 });
      vi.spyOn(CredentialStore.prototype, 'getDefaults').mockResolvedValue({ provider: 'ollama', model: 'test' });
      vi.spyOn(CredentialStore.prototype, 'getProvider').mockResolvedValue(null);
      vi.spyOn(CredentialStore.prototype, 'getDefaultUtilityModel').mockResolvedValue(null);
      const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      await runComplete(['--usage-file', usageFile, 'Judge this'], { version: 'test' });
      expect(write).toHaveBeenCalledWith('ALLOW\n');
      const record = JSON.parse(await readFile(usageFile, 'utf-8')) as Record<string, unknown>;
      expect(record).toMatchObject({ provider: 'ollama', model: 'test', usage: { input: 12, output: 3 } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('records the thinking level asked for', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cortex-complete-thinking-'));
    try {
      const usageFile = join(dir, 'usage.json');
      const server = ollamaServer();
      server.replies.push([{ message: { content: 'ALLOW' }, done: true, prompt_eval_count: 12, eval_count: 3 }]);
      vi.stubGlobal('fetch', server.fetch);
      vi.spyOn(config, 'loadConfig').mockResolvedValue({ contextWindowLimit: 8192 });
      vi.spyOn(CredentialStore.prototype, 'getDefaults').mockResolvedValue({ provider: 'ollama', model: 'test' });
      vi.spyOn(CredentialStore.prototype, 'getProvider').mockResolvedValue(null);
      vi.spyOn(CredentialStore.prototype, 'getDefaultUtilityModel').mockResolvedValue(null);
      const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      await runComplete(['--thinking', 'low', '--usage-file', usageFile, 'Judge this'], { version: 'test' });
      expect(write).toHaveBeenCalledWith('ALLOW\n');
      const record = JSON.parse(await readFile(usageFile, 'utf-8')) as Record<string, unknown>;
      expect(record).toMatchObject({ provider: 'ollama', model: 'test', thinkingLevel: 'low' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a thinking level it does not know', async () => {
    await expect(runComplete(['--thinking', 'extreme', 'Judge this'], { version: 'test' })).rejects.toThrow(/--thinking must be one of/);
  });
});
