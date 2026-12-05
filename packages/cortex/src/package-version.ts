/**
 * This package's own version, for records that name the Cortex they came
 * from (the session stream's `session.opened`).
 */

import { createRequire } from 'node:module';

let cachedVersion: string | null = null;

/** Read once from package.json; 'unknown' if it cannot be read. */
export function cortexPackageVersion(): string {
  if (cachedVersion !== null) return cachedVersion;
  try {
    // src/package-version.ts and dist/package-version.js both sit one
    // directory below the package root.
    const require = createRequire(import.meta.url);
    cachedVersion = (require('../package.json') as { version?: string }).version ?? 'unknown';
  } catch {
    cachedVersion = 'unknown';
  }
  return cachedVersion;
}
