/**
 * Attribution for model calls. Every call reaches the process-wide model
 * runtime, which cannot see who made it; the two call paths (the pi agent's
 * stream function and DirectCompletions) pass this explicitly (decision D11).
 */

import type { CallPurpose } from './protocol/records.js';

export interface InspectScope {
  agentId: string | null;
  loopPath?: string;
  runId?: string;
  purpose: CallPurpose;
  /** The tool call this request serves (Bash classifier, WebFetch summary). */
  parentToolCallId?: string;
  /** Seq of the composition manifest the request was built from (agentic turns). */
  manifestSeq?: number;
}
