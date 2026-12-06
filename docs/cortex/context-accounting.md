# Context accounting

How Cortex knows how full a loop's context window is, and how it publishes that. One owner, one definition, one number that compaction, consumers and the inspector all read.

## Why

Before this, five readers answered "how full is the context?" four ways:

| Reader | Number | What it described |
|---|---|---|
| Observational memory activation, microcompaction's cold trim | max(last measured request, estimate of full history) | the untrimmed source history |
| Failsafe ceiling | estimate of the trimmed view | the view, uncorrected |
| Background buffering, logs, sub-agent results | last measured request | last turn's request |
| Cortex Code footer, the agent's environment line, `/cost`, model switch | the max blend, copied three times | the untrimmed source history |
| Inspector | provider usage, or the manifest estimate in flight | the view |

Two defects compounded. The full-history estimate ignored microcompaction's trims, which only shorten the view, so after an idle gap the footer read 420k while the provider measured 307k. And the shared estimator (pi-ai's characters / 3.5) runs low on real sessions: across 555 recorded Opus 5.5 turn calls the provider counted a median 1.54x the estimate, rising from about 1.36x under 10k tokens to 1.59x above 150k as tool output and code take over. Anything reading the estimate alone, the failsafe included, was off by a third or more.

## The definition

**Context usage is the size of the next request this loop will send**: the system head, slots, observations, history after microcompaction's trims, and the view injections. The full stored history is a different figure with a different name, and compaction reads it only where it really means the source.

## The owner

`ContextAccount` (`packages/cortex/src/context-account.ts`), one per loop, held by the loop's compaction manager. It owns:

- **The window**: the effective window (the budget compaction keeps requests inside) and the model's own window.
- **The last measurement**: the provider's input for the loop's own last request (input + cache read + cache write) and when it arrived.
- **The calibration ratio**: provider tokens per estimated token, from the last measurement: `measured / estimate of the request that was measured`. The pipeline records that estimate when it finishes building each request.

A history rewrite (an observation swap, an overflow drop) invalidates the measurement, since it describes a context that no longer exists, but keeps the ratio: the ratio describes the content and the model, which did not change. A model change resets the ratio to 1.

Two guards keep a bad figure out:

- A request under 1,000 estimated tokens is measured but does not set the ratio; fixed overhead dominates it.
- A measurement implying a ratio outside 0.5 to 4 against a request of known size is refused, and the account keeps what it had. That shape is a provider reporting only uncached input, or a usage figure that belongs to some other request.

A measurement the account cannot tie to a request it built (a restored session, a test seam) is unverified. It anchors the next read, but it can only raise the figure: it is no evidence the context is smaller.

## The number

```
usage = measured + ratio × (estimate of the next request − estimate of the measured one)
```

The estimate replays microcompaction's existing trims (they persist across calls while the cache is warm). Right after a measurement, before anything changes, usage is exactly the measured figure; as messages arrive, only the growth is estimated, at the calibrated rate. Without a current measurement it is `ratio × estimate`.

The basis says how much of it is measured:

- `measured`: nothing changed since the provider measured it.
- `anchored`: the measurement plus what changed since, estimated at the ratio.
- `estimate`: no current measurement (a fresh loop, or history rewritten since). `calibrated` says whether the ratio was learned or is still 1.

## Published

`AgentLoop.contextUsage` and `CortexAgent.contextUsage` (the work loop) return a `ContextUsage`:

```ts
interface ContextUsage {
  tokens: number;          // the next request's size
  window: number;          // effective window
  modelWindow: number;
  utilization: number;     // tokens / window
  basis: 'measured' | 'anchored' | 'estimate';
  calibrated: boolean;     // a measurement set the ratio
  measured: { tokens: number; at: number } | null;
  ratio: number;           // provider tokens per estimated token
  parts: Array<{ kind: SegmentKind; name?: string; tokens: number }>; // calibrated, sums to tokens
}
```

`onContextUsage(handler)` fires when the account changes: a request was sent, a response was measured, history was rewritten, or the window changed. Between those, read the getter. The inspector probe records each change as `context.usage`, so the inspector shows Cortex's number instead of computing its own, and sizes an in-flight call as its manifest estimate at the loop's published ratio. Cortex Code's footer, environment line, `/cost` and model-switch warning all read `agent.contextUsage`, and the footer follows `onContextUsage`.

The old `currentContextTokenCount`, `estimateCurrentContextTokens()` and `updateCurrentContextTokenCount()` are removed. Consumers never feed measurements in: Cortex measures its own requests.

## Compaction

Compaction reads the same account, and works in estimate units internally so every comparison is like with like. Two conversions, and the difference matters:

- **Totals** (a whole request's size against a line) go through the anchor: `tokensFor(estimate)` and its inverse `estimateFor(tokens)`. Observational memory activation, microcompaction's cold trim on automatic prefix caches, the failsafe ceiling and the overflow target are totals.
- **Spans** (a share of the window, a piece of history) convert through the ratio alone: `spanToEstimate` and `spanToTokens`. Microcompaction's hot zone and degradation span, the verbatim tail's window share, the post-swap utilization estimate, background buffer pacing and the reflection threshold are spans.
- Absolute configured caps (`tailMaxTokens`, observer input caps, buffer floors) stay in estimate units. The observer's limits relate to the utility model, which the main loop's ratio does not describe.

Effect: compaction triggers on what the provider will actually count. Memory and trimming start later where trims had inflated the old figure; the failsafe and the overflow target fire at the share of the window they were set for, instead of a third late.

## Not covered

- Sizing a single piece of text (Read truncation, tool result persistence, skill budgets, the insertion cap) still uses the raw estimate. Those are local budgets, not window accounting.
- The ratio is per loop. A fresh sub-agent starts at ratio 1 until its first response.
