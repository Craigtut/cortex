import type { Command } from './index.js';

export const clearCommand: Command = {
  name: 'clear',
  description: 'Clear transcript',
  handler: (session) => {
    const app = session.getApp();
    if (!app) return;
    app.clearTranscript();
    // Fresh start: drop the captured intent so the tab is renamed by the next
    // prompt rather than lingering on the prior topic.
    session.resetTitle();
    // The classifier keeps its record: this clears the screen, not the
    // agent's conversation, and what the agent still remembers being asked
    // the classifier must remember too.
  },
};
