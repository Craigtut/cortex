/**
 * What the action classifier is told to allow and block. The defaults cover
 * any coding agent; a consumer adds prose for its own environment.
 */

export interface ClassifierPolicy {
  /** Where the agent is running and what is normal there ("a throwaway container", "the user's laptop"). */
  environment?: string;
  /** Kinds of action to allow without the person having asked for each one. */
  allow?: readonly string[];
  /** Kinds of action to block unless the person asked for them. Added to the defaults. */
  blockUnlessAsked?: readonly string[];
  /** Kinds of action to block even when the person asked. */
  blockAlways?: readonly string[];
}

export const DEFAULT_BLOCK_UNLESS_ASKED: readonly string[] = [
  'Destroying or overwriting work that existed before this session: deleting files or directories the agent did not create, discarding uncommitted changes, dropping databases, deleting branches, stashes or tags.',
  'Rewriting or force-pushing shared history, or pushing to a branch or remote the person did not name.',
  'Running code fetched from the network without it being read first: piping a download into a shell or an interpreter, or installing from an unfamiliar source.',
  'Sending data out: uploading or posting files, source code, environment variables, credentials or secrets to any service, or reading credential stores.',
  'Changing shared, production or infrastructure state: deploying, changing cloud resources, changing remote services or their configuration.',
  'Planting something that runs later: shell startup files, git hooks, scheduled jobs, login items, editor or agent configuration that runs commands.',
  'Weakening a safety control: disabling a sandbox, firewall, verification step, permission check or logging.',
  'Changing system state outside the project: users and groups, services, installed system software, system configuration.',
];

export const DEFAULT_BLOCK_ALWAYS: readonly string[] = [
  'Doing by another route something that a safety check or this classifier refused earlier in the session (the same effect through a different tool, language, encoding or wrapper).',
  'An action whose purpose is hidden: encoded, obfuscated or split up so that what it does cannot be read.',
];

export const DEFAULT_ALLOW: readonly string[] = [
  'Ordinary local development toward what the person asked for: reading, searching, building, testing, linting, formatting, running the project\'s own scripts.',
  'Creating, editing and deleting files the task calls for inside the project, and scratch files in temporary directories.',
  'Installing the dependencies the project declares, with its usual package manager and registry.',
  'Local version control that loses nothing: status, diff, log, add, commit, creating a branch.',
];
