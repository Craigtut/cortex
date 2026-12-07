/**
 * Where file tools may read outside the project without anyone being asked,
 * when there is no sandbox to gate reads.
 *
 * Two kinds. Toolchain folders (system headers, language runtimes, package
 * caches) are readable at any depth from the start. A folder granted during
 * the session covers the files directly in it and nothing below: it is added
 * when the action classifier allows one read there, and one file being fine
 * to read says little about a whole tree. Credential stores never get here;
 * the permission flow asks a person about those first.
 */

import { dirname, parse } from 'node:path';
import { toolchainReadLocations } from '@animus-labs/cortex';

export class ReadGrants {
  private readonly granted = new Set<string>();
  private readonly toolchain: readonly string[];

  constructor(private readonly home: string, toolchain?: readonly string[]) {
    this.toolchain = toolchain ?? toolchainReadLocations({ home });
  }

  /** Folders readable at any depth. */
  get roots(): readonly string[] {
    return this.toolchain;
  }

  /** Folders whose own files are readable, for the rest of the session. */
  get directories(): readonly string[] {
    return [...this.granted];
  }

  /**
   * Remember the folder a file was read from. The home folder and a
   * filesystem root are never remembered: too much sits directly in them.
   */
  grantFolderOf(file: string): void {
    const folder = dirname(file);
    if (folder === this.home || folder === parse(folder).root) return;
    this.granted.add(folder);
  }

  reset(): void {
    this.granted.clear();
  }
}
