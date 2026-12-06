import { describe, it, expect, vi } from 'vitest';
import { ContextAccount, MIN_CALIBRATION_ESTIMATE } from '../../src/context-account.js';
import type { RequestEstimate } from '../../src/context-account.js';

function request(...parts: Array<[string, number]>): RequestEstimate {
  return { parts: parts.map(([name, estTokens]) => ({ kind: 'slot' as const, name, estTokens })) };
}

/** An account whose last request (estimate `sent`) the provider measured at `measured`. */
function measuredAccount(sent: number, measured: number, window = 100_000): ContextAccount {
  const account = new ContextAccount();
  account.setWindow(window);
  account.noteSent(sent);
  expect(account.noteMeasured(measured, 1)).toBe(true);
  return account;
}

describe('ContextAccount', () => {
  it('reports the raw estimate before any measurement', () => {
    const account = new ContextAccount();
    account.setWindow(10_000);
    account.setModelWindow(20_000);

    const usage = account.usage(request(['a', 1_500], ['b', 500]));

    expect(usage).toMatchObject({
      tokens: 2_000, window: 10_000, modelWindow: 20_000, utilization: 0.2,
      basis: 'estimate', calibrated: false, measured: null, ratio: 1,
    });
  });

  it('learns the ratio from a measured request and reports the measurement unchanged', () => {
    const account = measuredAccount(10_000, 15_000);

    const usage = account.usage(request(['a', 10_000]));

    expect(account.ratio).toBe(1.5);
    expect(usage).toMatchObject({ tokens: 15_000, basis: 'measured', calibrated: true, measured: { tokens: 15_000, at: 1 } });
  });

  it('anchors on the measurement and adds only the change since, at the ratio', () => {
    const account = measuredAccount(10_000, 15_000);

    expect(account.usage(request(['a', 10_000], ['b', 2_000]))).toMatchObject({ tokens: 18_000, basis: 'anchored' });
    expect(account.usage(request(['a', 8_000]))).toMatchObject({ tokens: 12_000, basis: 'anchored' });
  });

  it('does not learn a ratio from a request too small to measure it', () => {
    const account = new ContextAccount();
    account.noteSent(MIN_CALIBRATION_ESTIMATE - 1);
    account.noteMeasured(2_000);

    expect(account.ratio).toBe(1);
    expect(account.usage(request(['a', MIN_CALIBRATION_ESTIMATE - 1])).calibrated).toBe(false);
  });

  it('refuses a measurement that cannot be the whole request and keeps what it had', () => {
    const account = measuredAccount(10_000, 15_000);
    account.noteSent(10_000);

    // 100 tokens for a 10k request: a provider reporting only uncached input.
    expect(account.noteMeasured(100)).toBe(false);
    expect(account.ratio).toBe(1.5);
    expect(account.lastMeasured?.tokens).toBe(15_000);
    // Too large is as implausible as too small.
    account.noteSent(10_000);
    expect(account.noteMeasured(41_000)).toBe(false);
    expect(account.ratio).toBe(1.5);
  });

  it('ignores a zero measurement', () => {
    const account = new ContextAccount();
    expect(account.noteMeasured(0)).toBe(false);
    expect(account.lastMeasured).toBeNull();
  });

  it('keeps the ratio across a history rewrite but drops the measurement', () => {
    const account = measuredAccount(10_000, 15_000);

    account.invalidate();
    const usage = account.usage(request(['a', 4_000]));

    expect(usage).toMatchObject({ tokens: 6_000, basis: 'estimate', calibrated: true, measured: null, ratio: 1.5 });
  });

  it('forgets the ratio on a model change', () => {
    const account = measuredAccount(10_000, 15_000);

    account.resetCalibration();

    expect(account.usage(request(['a', 4_000]))).toMatchObject({ tokens: 4_000, basis: 'estimate', calibrated: false, ratio: 1 });
  });

  it('lets an unverified measurement raise the figure but never lower it', () => {
    // A measurement with no request seen: a restored session, a test seam.
    const high = new ContextAccount();
    high.noteMeasured(19_500);
    expect(high.usage(request(['a', 5_000]))).toMatchObject({ tokens: 19_500, basis: 'measured' });

    const low = new ContextAccount();
    low.noteMeasured(100);
    expect(low.usage(request(['a', 5_000])).tokens).toBe(5_000);
  });

  it('trusts a verified measurement below what the ratio predicts', () => {
    const account = measuredAccount(10_000, 15_000);
    // Too small to recalibrate; the ratio says 1,200, the provider says 1,000.
    account.noteSent(800);
    account.noteMeasured(1_000);

    expect(account.usage(request(['a', 800]))).toMatchObject({ tokens: 1_000, basis: 'measured' });
  });

  it('splits the total across parts, summing exactly', () => {
    const account = measuredAccount(3_000, 4_001);

    const usage = account.usage(request(['a', 1_000], ['b', 1_000], ['c', 1_000]));

    expect(usage.parts.map((p) => p.name)).toEqual(['a', 'b', 'c']);
    expect(usage.parts.reduce((sum, p) => sum + p.tokens, 0)).toBe(4_001);
  });

  it('converts totals through the anchor and spans through the ratio alone', () => {
    const account = measuredAccount(10_000, 15_000);
    // Too small to recalibrate, so the ratio stays 1.5 and the measurement
    // carries a 250-token offset the ratio does not explain.
    account.noteSent(500);
    account.noteMeasured(1_000);

    expect(account.tokensFor(7_000)).toBe(10_750);
    expect(account.estimateFor(10_750)).toBe(7_000);
    expect(account.spanToEstimate(3_000)).toBe(2_000);
    expect(account.spanToTokens(2_000)).toBe(3_000);
  });

  it('tells listeners about every change, and survives a throwing one', () => {
    const account = new ContextAccount();
    const seen = vi.fn();
    account.onChange(() => { throw new Error('bad listener'); });
    const off = account.onChange(seen);

    account.setWindow(1_000);
    account.setWindow(1_000); // unchanged: no event
    account.noteSent(2_000);
    account.noteMeasured(2_500);
    account.invalidate();
    off();
    account.resetCalibration();

    expect(seen).toHaveBeenCalledTimes(4);
  });
});
