import { describe, it, expect } from 'vitest';
import { assistantUsage } from '../../src/pi-message.js';

describe('assistantUsage', () => {
  it('should extract usage from a full pi-ai AssistantMessage', () => {
    const assistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Hello!' }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      usage: {
        input: 1200,
        output: 350,
        cacheRead: 800,
        cacheWrite: 400,
        totalTokens: 1550,
        cost: {
          input: 0.0036,
          output: 0.00525,
          cacheRead: 0.0008,
          cacheWrite: 0.0015,
          total: 0.01115,
        },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    };

    const usage = assistantUsage(assistantMessage);
    expect(usage).not.toBeNull();
    expect(usage!.input).toBe(1200);
    expect(usage!.output).toBe(350);
    expect(usage!.cacheRead).toBe(800);
    expect(usage!.cacheWrite).toBe(400);
    expect(usage!.totalTokens).toBe(1550);
    expect(usage!.cost.total).toBe(0.01115);
    expect(usage!.model).toBe('claude-sonnet-4-20250514');
  });

  it('should return null for null/undefined input', () => {
    expect(assistantUsage(null)).toBeNull();
    expect(assistantUsage(undefined)).toBeNull();
  });

  it('should return null for non-object input', () => {
    expect(assistantUsage('string')).toBeNull();
    expect(assistantUsage(42)).toBeNull();
  });

  it('should return null when usage field is missing', () => {
    expect(assistantUsage({ role: 'assistant', content: 'hello' })).toBeNull();
  });

  it('should handle missing cost object gracefully', () => {
    const msg = {
      usage: {
        input: 100,
        output: 50,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 150,
        // no cost field
      },
    };

    const usage = assistantUsage(msg);
    expect(usage).not.toBeNull();
    expect(usage!.input).toBe(100);
    expect(usage!.output).toBe(50);
    expect(usage!.totalTokens).toBe(150);
    expect(usage!.cost.total).toBe(0);
  });

  it('should handle partial usage fields with defaults', () => {
    const msg = {
      usage: {
        input: 100,
        // output missing
        // cacheRead missing
        // cacheWrite missing
        // totalTokens missing
      },
    };

    const usage = assistantUsage(msg);
    expect(usage).not.toBeNull();
    expect(usage!.input).toBe(100);
    expect(usage!.output).toBe(0);
    expect(usage!.cacheRead).toBe(0);
    expect(usage!.cacheWrite).toBe(0);
    expect(usage!.totalTokens).toBe(100); // input + output fallback
  });

  it('should compute totalTokens as input + output when not provided', () => {
    const msg = {
      usage: {
        input: 200,
        output: 80,
      },
    };

    const usage = assistantUsage(msg);
    expect(usage).not.toBeNull();
    expect(usage!.totalTokens).toBe(280);
  });

  it('should not set model when model field is absent', () => {
    const msg = {
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
      },
    };

    const usage = assistantUsage(msg);
    expect(usage).not.toBeNull();
    expect(usage!.model).toBeUndefined();
  });
});
