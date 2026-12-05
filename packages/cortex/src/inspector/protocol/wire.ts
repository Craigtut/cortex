/**
 * Inspector wire messages: JSON text frames over the WebSocket between an app
 * and the hub, discriminated by `t`. Reference: docs/inspector/protocol.md.
 */

import type { AgentInfo, AnyRecord, LoopInfo } from './records.js';

export interface HelloMessage {
  t: 'hello';
  pid: number;
  appName: string;
  cortexVersion: string;
  platform: string;
  nodeVersion: string;
  /** Epoch ms when the probe started (roughly process start). */
  startedAt: number;
  agents: AgentInfo[];
  loops: LoopInfo[];
  recording: boolean;
}

export type CommandMethod = 'enable' | 'disable' | 'snapshot' | 'blobs.have';

export interface CommandParams {
  enable: Record<string, never>;
  disable: Record<string, never>;
  snapshot: { domains?: string[] };
  /** Blob hashes the hub already holds, so the app can skip sending them. */
  'blobs.have': { hashes: string[] };
}

export type AppToHub =
  | { t: 'auth.challenge'; v: number; nonceA: string }
  | { t: 'auth.confirm'; proofA: string }
  | HelloMessage
  | { t: 'blobs'; items: Array<{ hash: string; json: string }> }
  | { t: 'records'; items: AnyRecord[] }
  | { t: 'command.result'; id: string; ok: boolean; error?: string };

export type HubToApp =
  | { t: 'auth.response'; nonceH: string; proofH: string }
  | { t: 'auth.ok'; sessionId: string }
  | { t: 'auth.error'; message: string }
  | { t: 'command'; id: string; method: CommandMethod; params?: CommandParams[CommandMethod] };
