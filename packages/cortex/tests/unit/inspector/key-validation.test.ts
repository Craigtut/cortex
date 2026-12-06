import { describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock('../../../src/model-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/model-runtime.js')>()),
  streamModelSimple: (_model: unknown, _context: unknown, options: Record<string, unknown>) => {
    sent.push(options);
    return { result: async () => ({ role: 'assistant', content: [{ type: 'text', text: 'h' }], stopReason: 'stop' }) };
  },
}));

const { validateProviderApiKey } = await import('../../../src/provider-manager/api-key-validation.js');

describe('API key validation attribution', () => {
  it('scopes its model call as key validation, outside any agent', async () => {
    const result = await validateProviderApiKey('anthropic', 'sk-ant-test');
    expect(result.valid).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!['inspect']).toEqual({ agentId: null, purpose: 'key_validation' });
  });
});
