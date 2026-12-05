/**
 * `@animus-labs/cortex/inspector`: the inspector protocol and the shared
 * pieces the hub needs (key file, auth, canonical hashing). The probe itself
 * stays internal to Cortex. Reference: docs/inspector/.
 */

export * from './protocol/index.js';
export {
  inspectorPaths,
  readInspectorKey,
  writeInspectorKey,
  inspectorKeyExists,
  insecureKeyReason,
  ensureInspectorDir,
  readInspectorConfig,
  writeInspectorConfig,
} from './key-file.js';
export type { InspectorPaths, InspectorFileConfig } from './key-file.js';
export { INSPECTOR_UPGRADE_PROTOCOL } from './connection.js';
export type { InspectScope } from './scope.js';
