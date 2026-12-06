/**
 * Attribution for model calls. Every call reaches the process-wide model
 * runtime, which cannot see who made it; the two call paths (the pi agent's
 * stream function and DirectCompletions) pass this explicitly (decision D11).
 */

import type { CallPurpose, RecordDataMap } from './protocol/records.js';

export interface InspectScope {
  agentId: string | null;
  loopPath?: string;
  runId?: string;
  purpose: CallPurpose;
  /** The tool call this request serves (Bash classifier, WebFetch summary). */
  parentToolCallId?: string;
  /** The composition of the request, for agentic turns. */
  manifest?: Omit<RecordDataMap['context.manifest'], 'callId'>;
  /**
   * Told the call id the tap assigns this request, so the caller can link
   * the records that follow from it (the turn, its tool calls) to the call.
   * Called only while the probe records.
   */
  onCallId?: (callId: string) => void;
}
