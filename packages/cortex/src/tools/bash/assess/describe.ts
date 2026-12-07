/** Plain-language text for a concern, for a prompt, a classifier or a refusal. */

import type { Concern } from './assess.js';

export function describeConcern(concern: Concern): string {
  switch (concern.kind) {
    case 'uncertain':
      return `Part of this command could not be analysed: ${concern.detail}.`;
    case 'write-outside-project':
      return `It writes outside the project: ${concern.path} (${concern.by}).`;
    case 'unresolved-write-target':
      return `It writes to a location that is only known when it runs: ${concern.target} (${concern.by}).`;
    case 'link-outside-project':
      return `It creates a link to a path outside the project: ${concern.path}.`;
    case 'destructive-unresolved-target':
      return concern.detail;
    case 'deletes-project':
      return `It recursively deletes ${concern.path}, which is the project, a folder above it, or a top-level folder in the home directory.`;
    case 'elevated':
      return `It runs with elevated privileges (${concern.via}).`;
    case 'sensitive-write':
      return `It writes to ${concern.path}, a place where a file is run later without asking (${concern.by}).`;
    case 'credential-access':
      return `It names a credential store: ${concern.path}.`;
  }
}
