/**
 * A loop's context account: the one owner of how full its context window is
 * (docs/cortex/context-accounting.md).
 *
 * Context usage means the size of the next request the loop will send. The
 * account holds the window, the provider's measurement of the loop's last
 * request, and the calibration ratio that measurement implies (provider
 * tokens per estimated token). Usage starts from the measurement and adds
 * only what changed since, at the calibrated rate:
 *
 *   tokens = measured + ratio × (estimate now − estimate of the measured request)
 *
 * which is `ratio × estimate + offset`, the offset being whatever the ratio
 * alone does not explain (about zero, except when the ratio hit its bounds).
 * Without a current measurement it is `ratio × estimate`.
 *
 * The account never estimates anything itself. The context pipeline hands
 * it the estimate of each request it builds and of the next one on demand,
 * so the account stays free of messages and of how a request is composed.
 */

import type { SegmentKind } from './inspector/protocol/records.js';

export type ContextUsageBasis = 'measured' | 'anchored' | 'estimate';

/** One part of the next request, in provider tokens. */
export interface ContextUsagePart {
  kind: SegmentKind;
  name?: string;
  tokens: number;
}

/** How full a loop's context is: the size of its next request against its window. */
export interface ContextUsage {
  /** The next request's size, in provider tokens. */
  tokens: number;
  /** The effective window: the budget compaction keeps requests inside. */
  window: number;
  /** The model's own context window. */
  modelWindow: number;
  /** tokens / window (0 without a window). */
  utilization: number;
  /**
   * `measured`: nothing changed since the provider measured it.
   * `anchored`: the measurement plus what changed since, estimated at the ratio.
   * `estimate`: no current measurement (a fresh loop, or history rewritten
   * since); the estimate at the ratio, which `calibrated` says was learned.
   */
  basis: ContextUsageBasis;
  /** Whether a measurement set the ratio (false: ratio 1, the raw estimate). */
  calibrated: boolean;
  /** The provider's measurement of this loop's last request, while it still describes the history. */
  measured: { tokens: number; at: number } | null;
  /** Provider tokens per estimated token. */
  ratio: number;
  /** The request by part, calibrated; sums to `tokens`. */
  parts: ContextUsagePart[];
}

/** A request's estimate, by part, in estimate units. */
export interface RequestEstimate {
  parts: ReadonlyArray<{ kind: SegmentKind; name?: string; estTokens: number }>;
}

/** Below this many estimated tokens a measurement is too small to set the ratio. */
export const MIN_CALIBRATION_ESTIMATE = 1_000;
/** A measurement implying a ratio outside these is not of the whole request. */
const MIN_RATIO = 0.5;
const MAX_RATIO = 4;

export class ContextAccount {
  private effectiveWindow = 0;
  private modelWindowValue = 0;
  /** Estimate of the request most recently sent, until its response measures it. */
  private sentEstimate: number | null = null;
  /**
   * `verified`: the account saw the measured request's size. An unverified
   * measurement binds its estimate at the next read and can only raise the
   * figure: tied to no request, it is no evidence the context is smaller.
   */
  private measurement: { tokens: number; estimate: number | null; verified: boolean; at: number } | null = null;
  private ratioValue = 1;
  private calibrated = false;
  private readonly listeners = new Set<() => void>();

  get window(): number {
    return this.effectiveWindow;
  }

  get modelWindow(): number {
    return this.modelWindowValue;
  }

  /** Provider tokens per estimated token (1 until a measurement sets it). */
  get ratio(): number {
    return this.ratioValue;
  }

  /** The last measurement, while it still describes the history. */
  get lastMeasured(): { tokens: number; at: number } | null {
    return this.measurement ? { tokens: this.measurement.tokens, at: this.measurement.at } : null;
  }

  setWindow(window: number): void {
    if (window === this.effectiveWindow) return;
    this.effectiveWindow = window;
    this.changed();
  }

  setModelWindow(window: number): void {
    if (window === this.modelWindowValue) return;
    this.modelWindowValue = window;
    this.changed();
  }

  /** The pipeline finished building a request with this estimate. */
  noteSent(estimate: number): void {
    this.sentEstimate = estimate;
    this.changed();
  }

  /**
   * The provider measured the loop's last request (input + cache read +
   * cache write). Returns false when the figure cannot be the whole request:
   * against a request of known size it implies a ratio outside the sanity
   * bounds, the shape of a provider counting only uncached input. The
   * account then keeps what it had.
   */
  noteMeasured(tokens: number, at = Date.now()): boolean {
    if (!(tokens > 0)) return false;
    const estimate = this.sentEstimate;
    this.sentEstimate = null;
    if (estimate !== null && estimate >= MIN_CALIBRATION_ESTIMATE) {
      const ratio = tokens / estimate;
      if (ratio < MIN_RATIO || ratio > MAX_RATIO) return false;
      this.ratioValue = ratio;
      this.calibrated = true;
    }
    this.measurement = { tokens, estimate, verified: estimate !== null, at };
    this.changed();
    return true;
  }

  /**
   * A history rewrite: the measurement describes a context that no longer
   * exists. The ratio stays; it describes the content and the model.
   */
  invalidate(): void {
    if (!this.measurement && this.sentEstimate === null) return;
    this.measurement = null;
    this.sentEstimate = null;
    this.changed();
  }

  /** A model change: the ratio described the old model's tokenizer. */
  resetCalibration(): void {
    this.measurement = null;
    this.sentEstimate = null;
    this.ratioValue = 1;
    this.calibrated = false;
    this.changed();
  }

  /**
   * The size, in provider tokens, of a whole request whose estimate is
   * `estimate`: the measurement plus the change since, at the ratio. For
   * totals; a span (a share of the window, a piece of history) converts
   * with {@link spanToEstimate} instead.
   */
  tokensFor(estimate: number): number {
    return Math.max(0, this.ratioValue * estimate + this.offset(estimate));
  }

  /** The inverse of {@link tokensFor}: the request estimate that would come to `tokens`. */
  estimateFor(tokens: number): number {
    return Math.max(0, (tokens - this.offset(null)) / this.ratioValue);
  }

  /** A span of provider tokens (a share of the window, a budget) in estimate units. */
  spanToEstimate(tokens: number): number {
    return tokens / this.ratioValue;
  }

  /** A span of estimate units in provider tokens. */
  spanToTokens(estimate: number): number {
    return estimate * this.ratioValue;
  }

  /** Usage for the next request, given its estimate by part. */
  usage(next: RequestEstimate): ContextUsage {
    const estimate = next.parts.reduce((sum, p) => sum + p.estTokens, 0);
    const tokens = Math.round(this.tokensFor(estimate));
    const m = this.measurement;
    const basis: ContextUsageBasis = !m ? 'estimate' : Math.abs(estimate - (m.estimate ?? estimate)) < 0.5 ? 'measured' : 'anchored';
    return {
      tokens,
      window: this.effectiveWindow,
      modelWindow: this.modelWindowValue,
      utilization: this.effectiveWindow > 0 ? tokens / this.effectiveWindow : 0,
      basis,
      calibrated: this.calibrated,
      measured: this.lastMeasured,
      ratio: this.ratioValue,
      parts: scaleParts(next.parts, estimate, tokens),
    };
  }

  /**
   * What the measurement says beyond the ratio: `measured − ratio × its
   * estimate`. An unverified measurement binds to `current` (it measured
   * the context as it stands) and never pulls the figure down.
   */
  private offset(current: number | null): number {
    const m = this.measurement;
    if (!m) return 0;
    if (m.estimate === null) {
      if (current === null) return 0;
      m.estimate = current;
    }
    const offset = m.tokens - this.ratioValue * m.estimate;
    return m.verified ? offset : Math.max(0, offset);
  }

  /** Called after any change. Returns the unsubscriber. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A listener's failure must not break the measurement that triggered it.
      }
    }
  }
}

/** Parts in provider tokens, rounded so they sum exactly to `total`. */
function scaleParts(parts: RequestEstimate['parts'], estimate: number, total: number): ContextUsagePart[] {
  const scale = estimate > 0 ? total / estimate : 0;
  const scaled = parts.map((p) => ({ kind: p.kind, ...(p.name !== undefined ? { name: p.name } : {}), tokens: Math.round(p.estTokens * scale) }));
  const drift = total - scaled.reduce((sum, p) => sum + p.tokens, 0);
  if (drift !== 0 && scaled.length > 0) {
    const largest = scaled.reduce((best, p) => (p.tokens > best.tokens ? p : best));
    largest.tokens += drift;
  }
  return scaled;
}
