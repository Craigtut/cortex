/**
 * Process tree termination shared by the Bash tool (timeouts) and the
 * per-agent tool runtime (destroy-time cleanup of background tasks).
 */

import * as child_process from 'node:child_process';

/**
 * Kill the entire process tree rooted at a spawned child process.
 * Unix: send SIGKILL to the process group (Bash spawns detached, so the
 * child is its own group leader and grandchildren die with it).
 * Windows: use taskkill /F /T.
 */
export function killProcessTree(proc: child_process.ChildProcess): void {
  signalProcessTree(proc, 'SIGKILL');
}

/**
 * Send `signal` to the whole process tree rooted at a spawned child, so what
 * the shell started (a dev server under `npm run dev`) gets it too.
 * Unix: the process group, as for `killProcessTree`. Windows has no signals:
 * the tree is ended with taskkill /F /T whatever the signal.
 */
export function signalProcessTree(proc: child_process.ChildProcess, signal: NodeJS.Signals): void {
  if (!proc.pid) return;

  try {
    if (process.platform === 'win32') {
      child_process.execFileSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { stdio: 'ignore' });
    } else {
      process.kill(-proc.pid, signal);
    }
  } catch {
    // The group may be gone already, or the process may not lead one.
    try {
      proc.kill(signal);
    } catch {
      // Ignore
    }
  }
}
