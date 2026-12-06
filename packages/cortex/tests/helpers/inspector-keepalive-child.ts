/**
 * Child process for the keep-alive test. argv: <key dir> <mode> [record dir].
 * `attach` dials the hub the key directory names, waits until the hub
 * attaches it, and records into the stream; `dormant` registers and records
 * without waiting for anything. Either way the script then returns, and the
 * parent checks that the process exits on its own, with the hub connection
 * (or the dial timer, or the recording) still open.
 */
import { InspectorProbe } from '../../src/inspector/probe.js';
import { inspectorPaths } from '../../src/inspector/key-file.js';

const dir = process.argv[2];
if (!dir) throw new Error('usage: inspector-keepalive-child <key dir>');
const mode = process.argv[3];
const recordDir = process.argv[4];
const probe = new InspectorProbe({
  paths: inspectorPaths(dir),
  env: recordDir ? { CORTEX_INSPECT: 'record', CORTEX_INSPECT_DIR: recordDir } : {},
  appName: 'keepalive-child',
  connection: { dialIntervalMs: 20, maxBackoffMs: 40 },
});
probe.registerAgent({ mode: 'standalone' });
if (mode === 'attach') {
  // The probe's own handles are unref'd, so the wait holds the process open itself.
  const hold = setInterval(() => {}, 1_000);
  await new Promise<void>((resolve) => {
    if (probe.isAttached) resolve();
    else probe.onStateChange((state) => { if (state === 'attached') resolve(); });
  });
  clearInterval(hold);
}
for (let i = 0; i < 5; i++) {
  probe.emit('log.line', { agentId: 'a1' }, { level: 'info', message: `child line ${i}` });
}
process.stdout.write(`READY ${probe.connectionState} ${probe.recordingDir ?? '-'}\n`);
