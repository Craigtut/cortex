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
    // And the classifier judges what the person asks from here on, not what
    // they asked before the clear.
    session.resetClassifier();
  },
};
