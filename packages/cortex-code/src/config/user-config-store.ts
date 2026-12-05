/**
 * Writes user-scope preferences back to the global config file
 * (~/.cortex/config.json), the same file loadConfig reads.
 *
 * The file is also edited by hand, so a write changes only the one top-level
 * key it was asked to set and keeps everything else as it was. A file that
 * exists but does not parse is never overwritten: replacing it would throw
 * away the user's hand-written settings to save one menu choice.
 */

import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { GLOBAL_CONFIG_PATH, type CortexCodeConfig } from './config.js';
import { withFileLock } from '../utils/file-lock.js';

export class UserConfigFileError extends Error {
  constructor(path: string, reason: string) {
    super(`Cannot update ${path}: ${reason}. Fix the file by hand, then try again.`);
    this.name = 'UserConfigFileError';
  }
}

export class UserConfigStore {
  constructor(private readonly path: string = GLOBAL_CONFIG_PATH) {}

  /** Set one top-level key, preserving every other key in the file. */
  set<K extends keyof CortexCodeConfig>(key: K, value: CortexCodeConfig[K]): Promise<void> {
    return withFileLock(this.path, async () => {
      const config = await this.read();
      config[key] = value;
      await this.write(config);
    });
  }

  private async read(): Promise<Record<string, unknown>> {
    let content: string;
    try {
      content = await readFile(this.path, 'utf-8');
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return {};
      throw new UserConfigFileError(this.path, (error as Error).message);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new UserConfigFileError(this.path, 'it is not valid JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new UserConfigFileError(this.path, 'it is not a JSON object');
    }
    return parsed as Record<string, unknown>;
  }

  /** Write beside the file and rename over it, so a crash never leaves it torn. */
  private async write(config: Record<string, unknown>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
      await rename(temp, this.path);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }
}
