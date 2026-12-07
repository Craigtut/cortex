import { describe, expect, it } from 'vitest';
import { splitModelCatalog } from '../../src/providers/model-picker-catalog.js';

function split(provider: string, ids: string[]) {
  const { latest, more } = splitModelCatalog(provider, ids.map(id => ({ id })));
  return { latest: latest.map(model => model.id), more: more.map(model => model.id) };
}

describe('model picker catalog', () => {
  it('keeps the newest numeric generation of each Claude tier and groups snapshots', () => {
    expect(split('anthropic', [
      'claude-3-5-haiku-20241022', 'claude-haiku-4-5', 'claude-fable-5-2',
      'claude-fable-5-10', 'claude-opus-5-5-20261001', 'claude-opus-5-5', 'claude-sonnet-5-5',
    ])).toEqual({
      latest: ['claude-haiku-4-5', 'claude-fable-5-10', 'claude-opus-5-5', 'claude-sonnet-5-5'],
      more: ['claude-3-5-haiku-20241022', 'claude-fable-5-2', 'claude-opus-5-5-20261001'],
    });
  });

  it('keeps GPT and Gemini tiers distinct and prefers stable IDs at the same version', () => {
    expect(split('openai', [
      'gpt-4o-mini-2024-07-18', 'gpt-5.4-mini', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.2-sol',
    ])).toEqual({
      latest: ['gpt-5.4-mini', 'gpt-6-luna', 'gpt-6.2-sol'],
      more: ['gpt-4o-mini-2024-07-18', 'gpt-6.1-sol'],
    });
    expect(split('google', [
      'gemini-3.5-flash', 'gemini-3.8-flash-preview', 'gemini-3.8-flash',
      'gemini-3.5-flash-lite', 'gemini-flash-latest', 'gemini-3.1-pro-preview', 'gemini-4-neon',
    ])).toEqual({
      latest: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-4-neon'],
      more: ['gemini-3.5-flash', 'gemini-3.8-flash-preview', 'gemini-flash-latest'],
    });
  });

  it('keeps namespaces, routes, and unknown models distinct in gateway catalogs', () => {
    expect(split('openrouter', [
      'z-ai/glm-5.2', 'z-ai/glm-5.4', 'z-ai/glm-5.3-flash',
      'anthropic/claude-sonnet-4.6', 'anthropic/claude-sonnet-5.5', 'anthropic/claude-sonnet-4.6:batch',
      'other/claude-sonnet-4.6', 'unknown/widget-1', 'unknown/widget-2',
    ])).toEqual({
      latest: [
        'z-ai/glm-5.4', 'z-ai/glm-5.3-flash', 'anthropic/claude-sonnet-5.5',
        'anthropic/claude-sonnet-4.6:batch', 'other/claude-sonnet-4.6', 'unknown/widget-1', 'unknown/widget-2',
      ],
      more: ['z-ai/glm-5.2', 'anthropic/claude-sonnet-4.6'],
    });
    expect(split('amazon-bedrock', [
      'global.anthropic.claude-opus-4-6-v1', 'global.anthropic.claude-opus-5-5', 'eu.anthropic.claude-opus-4-6-v1',
    ])).toEqual({
      latest: ['global.anthropic.claude-opus-5-5', 'eu.anthropic.claude-opus-4-6-v1'],
      more: ['global.anthropic.claude-opus-4-6-v1'],
    });
  });

  it('uses the same version ordering for dashed and dotted versions from smaller providers', () => {
    expect(split('mistral', ['zai-glm-5-3', 'zai-glm-5-3-flash', 'zai-glm-5.4'])).toEqual({
      latest: ['zai-glm-5-3-flash', 'zai-glm-5.4'],
      more: ['zai-glm-5-3'],
    });
  });

  it('keeps all installed Ollama tags visible', () => {
    const ids = ['glm-5.2', 'glm-5.4', 'qwen3.5:8b', 'qwen3.6:4b'];
    expect(split('ollama', ids)).toEqual({ latest: ids, more: [] });
  });
});
