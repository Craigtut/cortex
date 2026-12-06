import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  CompactionManager,
  buildCompactionConfig,
  DEFAULT_COMPACTION_CONFIG,
} from '../../../src/compaction/index.js';
import type { AgentContext, AgentMessage } from '../../../src/context-manager.js';
import type { CortexCompactionConfig } from '../../../src/types.js';
import type { ObservationEvent } from '../../../src/compaction/observational/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeUserMsg(content: string): AgentMessage {
  return { role: 'user', content };
}

function makeAssistantMsg(content: string): AgentMessage {
  return { role: 'assistant', content };
}

function buildHistory(turnCount: number): AgentMessage[] {
  const history: AgentMessage[] = [];
  for (let i = 0; i < turnCount; i++) {
    history.push(makeUserMsg(`User message ${i}`));
    history.push(makeAssistantMsg(`Assistant response ${i}`));
  }
  return history;
}

function makeContext(messages: AgentMessage[]): AgentContext {
  return {
    systemPrompt: 'System prompt content',
    model: {},
    messages,
    tools: [],
    thinkingLevel: 'none',
  };
}

// ---------------------------------------------------------------------------
// Tests: buildCompactionConfig
// ---------------------------------------------------------------------------

describe('buildCompactionConfig', () => {
  it('returns defaults when no overrides provided', () => {
    const config = buildCompactionConfig();
    expect(config).toEqual(DEFAULT_COMPACTION_CONFIG);
  });

  it('returns defaults when undefined is passed', () => {
    const config = buildCompactionConfig(undefined);
    expect(config).toEqual(DEFAULT_COMPACTION_CONFIG);
  });

  it('applies partial microcompaction overrides', () => {
    const config = buildCompactionConfig({
      microcompaction: { maxResultTokens: 25_000 } as CortexCompactionConfig['microcompaction'],
    });

    expect(config.microcompaction.maxResultTokens).toBe(25_000);
    expect(config.microcompaction.trimFloorRatio).toBe(0.25); // default
  });

  it('rejects the removed classic strategy and its settings, naming the removal', () => {
    const removed = [
      { strategy: 'classic' },
      { compaction: { threshold: 0.8, preserveRecentTurns: 8 } },
      { adaptive: { enabled: false } },
    ];
    for (const legacy of removed) {
      expect(() => buildCompactionConfig(legacy as Partial<CortexCompactionConfig>))
        .toThrow('Classic compaction was removed');
    }
    // Precondition: the check rejects the removed settings, not any config.
    expect(() => buildCompactionConfig({ strategy: 'observational' } as Partial<CortexCompactionConfig>)).not.toThrow();
  });

  it('applies failsafe overrides', () => {
    const config = buildCompactionConfig({
      failsafe: { threshold: 0.85 },
    });

    expect(config.failsafe.threshold).toBe(0.85);
  });
});

// ---------------------------------------------------------------------------
// Tests: CompactionManager
// ---------------------------------------------------------------------------

describe('CompactionManager', () => {
  let manager: CompactionManager;

  beforeEach(() => {
    manager = new CompactionManager(buildCompactionConfig(), 2);
  });

  // -----------------------------------------------------------------------
  // Configuration
  // -----------------------------------------------------------------------

  describe('configuration', () => {
    it('tracks context window size', () => {
      manager.setContextWindow(200_000);
      expect(manager.contextWindow).toBe(200_000);
    });
  });

  // -----------------------------------------------------------------------
  // Cache-aware gating
  // -----------------------------------------------------------------------

  describe('cache-aware gating', () => {
    it('reports cache cold when no provider info is set', () => {
      expect(manager.isCacheCold()).toBe(true);
    });

    it('reports cache cold when caching is unsupported', () => {
      manager.setCacheInfo('google', 'long');
      expect(manager.providerCacheTtlMs).toBe(0);
      expect(manager.isCacheCold()).toBe(true);
    });

    it('reports cache cold when retention is none', () => {
      manager.setCacheInfo('anthropic', 'none');
      expect(manager.providerCacheTtlMs).toBe(0);
      expect(manager.isCacheCold()).toBe(true);
    });

    it('resolves Anthropic short TTL to 5 minutes', () => {
      manager.setCacheInfo('anthropic', 'short');
      expect(manager.providerCacheTtlMs).toBe(300_000);
    });

    it('resolves Anthropic long TTL to 1 hour', () => {
      manager.setCacheInfo('anthropic', 'long');
      expect(manager.providerCacheTtlMs).toBe(3_600_000);
    });

    it('resolves OpenAI short TTL to 10 minutes', () => {
      manager.setCacheInfo('openai', 'short');
      expect(manager.providerCacheTtlMs).toBe(600_000);
    });

    it('resolves OpenAI long TTL to 24 hours', () => {
      manager.setCacheInfo('openai', 'long');
      expect(manager.providerCacheTtlMs).toBe(86_400_000);
    });

    it('reports cache cold when no LLM call has been recorded', () => {
      manager.setCacheInfo('anthropic', 'short');
      expect(manager.lastLlmCallTimestamp).toBeNull();
      expect(manager.isCacheCold()).toBe(true);
    });

    it('reports cache warm immediately after an LLM call', () => {
      manager.setCacheInfo('anthropic', 'short');
      manager.noteMeasured(1000);
      expect(manager.lastLlmCallTimestamp).not.toBeNull();
      expect(manager.isCacheCold()).toBe(false);
    });

    it('reports cache cold after the TTL has elapsed', () => {
      manager.setCacheInfo('anthropic', 'short'); // 5 min TTL
      manager.noteMeasured(1000);
      const callTime = manager.lastLlmCallTimestamp!;
      // Simulate 6 minutes passing
      expect(manager.isCacheCold(callTime + 360_000)).toBe(true);
    });

    it('reports cache warm just before the TTL boundary', () => {
      manager.setCacheInfo('anthropic', 'short'); // 5 min TTL
      manager.noteMeasured(1000);
      const callTime = manager.lastLlmCallTimestamp!;
      // 4 minutes 59 seconds: still warm
      expect(manager.isCacheCold(callTime + 299_000)).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Token Tracking
  // -----------------------------------------------------------------------

  describe('token tracking', () => {
    it('records the measurement in its context account', () => {
      expect(manager.account.lastMeasured).toBeNull();
      manager.noteMeasured(50_000);
      expect(manager.account.lastMeasured?.tokens).toBe(50_000);
    });

    it('forgets the measurement on a history rewrite but keeps the calibration', () => {
      manager.account.noteSent(10_000);
      manager.noteMeasured(15_000);
      manager.invalidateMeasurement();
      expect(manager.account.lastMeasured).toBeNull();
      expect(manager.account.ratio).toBe(1.5);
    });
  });

  // -----------------------------------------------------------------------
  // Cleanup
  // -----------------------------------------------------------------------

  describe('destroy', () => {
    it('resets all state', () => {
      manager.setContextWindow(200_000);
      manager.noteMeasured(100_000);

      manager.destroy();

      expect(manager.account.lastMeasured).toBeNull();
    });
  });
});
