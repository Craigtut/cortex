import { describe, expect, it, vi } from 'vitest';
import { clearCommand } from '../../src/commands/clear.js';
import type { CommandSession } from '../../src/commands/index.js';

describe('/clear', () => {
  it('clears the transcript, the title and what the classifier remembers', async () => {
    const app = { clearTranscript: vi.fn() };
    const session = {
      getApp: () => app,
      resetTitle: vi.fn(),
      resetClassifier: vi.fn(),
    };
    await clearCommand.handler(session as unknown as CommandSession, []);
    expect(app.clearTranscript).toHaveBeenCalledOnce();
    expect(session.resetTitle).toHaveBeenCalledOnce();
    expect(session.resetClassifier).toHaveBeenCalledOnce();
  });
});
