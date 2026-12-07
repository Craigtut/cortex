/**
 * The `permissions` block of the user's ~/.cortex/config.json: the mode a
 * session starts in and what the action classifier is told.
 *
 * Read from the global config only (see USER_SCOPE_KEYS): a repository can
 * make a session stricter through its permission rules, never looser through
 * its config. Bypass is never a configured default. It is chosen for one
 * session, by flag or by command.
 */

import type { ClassifierPolicy } from '@animus-labs/cortex';
import { z } from 'zod';
import type { PermissionMode } from '../permissions/mode.js';

/** The modes a config may name as the default. */
export type ConfiguredPermissionMode = Extract<PermissionMode, 'ask' | 'auto'>;

export interface PermissionsConfig {
  /** `ask` or `auto`. Default: `auto`. */
  defaultMode?: ConfiguredPermissionMode;
  /** Added to what the action classifier is told. See ClassifierPolicy. */
  classifier?: ClassifierPolicy;
}

const ruleList = z.array(z.string().trim().min(1)).readonly();

const classifierPolicySchema = z.strictObject({
  environment: z.string().trim().min(1).optional(),
  allow: ruleList.optional(),
  blockUnlessAsked: ruleList.optional(),
  blockAlways: ruleList.optional(),
});

const defaultModeSchema = z.enum(['ask', 'auto']);

export interface PermissionSettings {
  /** The configured default, or null when none (or an invalid one) is set. */
  defaultMode: ConfiguredPermissionMode | null;
  classifierPolicy: ClassifierPolicy | undefined;
  /** One line per value that was set but not accepted, for the person to fix. */
  warnings: string[];
}

/**
 * Total, like resolveDisplaySettings: a value that fails validation is
 * dropped with a warning instead of failing startup.
 */
export function resolvePermissionSettings(configured: unknown): PermissionSettings {
  const settings: PermissionSettings = { defaultMode: null, classifierPolicy: undefined, warnings: [] };
  if (configured === undefined) return settings;
  if (typeof configured !== 'object' || configured === null) {
    settings.warnings.push('Ignoring "permissions" in ~/.cortex/config.json: it must be an object.');
    return settings;
  }
  const block = configured as Record<string, unknown>;

  if (block['defaultMode'] !== undefined) {
    const mode = defaultModeSchema.safeParse(block['defaultMode']);
    if (mode.success) {
      settings.defaultMode = mode.data;
    } else if (block['defaultMode'] === 'bypass') {
      settings.warnings.push('Ignoring permissions.defaultMode "bypass": bypass is chosen per session with --dangerously-bypass-permissions or /permissions.');
    } else {
      settings.warnings.push('Ignoring permissions.defaultMode: it must be "ask" or "auto".');
    }
  }

  if (block['classifier'] !== undefined) {
    const policy = classifierPolicySchema.safeParse(block['classifier']);
    if (policy.success) {
      const { environment, allow, blockUnlessAsked, blockAlways } = policy.data;
      settings.classifierPolicy = {
        ...(environment !== undefined ? { environment } : {}),
        ...(allow !== undefined ? { allow } : {}),
        ...(blockUnlessAsked !== undefined ? { blockUnlessAsked } : {}),
        ...(blockAlways !== undefined ? { blockAlways } : {}),
      };
    } else {
      const issue = policy.error.issues[0];
      const where = issue && issue.path.length > 0 ? `.${issue.path.join('.')}` : '';
      settings.warnings.push(`Ignoring permissions.classifier${where}: ${issue?.message ?? 'invalid'}.`);
    }
  }

  return settings;
}
