import { describe, expect, it, vi } from 'vitest';
import { clearCommand } from '../../src/commands/clear.js';
import type { CommandSession } from '../../src/commands/index.js';

describe('/clear', () => {
  it('clears the transcript and the title, and keeps what the classifier remembers', async () => {
    const app = { clearTranscript: vi.fn() };
    const session = {
      getApp: () => app,
      resetTitle: vi.fn(),
      resetClassifier: vi.fn(),
    };
    await clearCommand.handler(session as unknown as CommandSession, []);
    expect(app.clearTranscript).toHaveBeenCalledOnce();
    expect(session.resetTitle).toHaveBeenCalledOnce();
    // The agent still has the conversation, so the classifier keeps what the person asked.
    expect(session.resetClassifier).not.toHaveBeenCalled();
  });
});
