import type { ProviderManager } from '@animus-labs/cortex';
import type { SelectItem } from '@earendil-works/pi-tui';

export const MODEL_PICKER_PAGE_SIZE = 12;

export async function listModelPickerCatalog(manager: ProviderManager, provider: string) {
  return manager.listModels(provider, { accountSpecific: true, includeAll: true });
}

interface ModelGeneration {
  family: string;
  version: readonly number[];
}

// Pi exposes IDs and capabilities, but no model family or release ordering.
// Only group naming schemes we recognize. Keep the namespace (and, for
// Bedrock, the inference region) because those affect which model is invoked.
const CLAUDE = /^(?<family>claude-[a-z]+)-(?<major>\d{1,2})(?:[.-](?<minor>\d{1,2}))?(?:-(?<date>20\d{6})|(?<alias>-latest))?(?:-v\d+(?::\d+)?)?$/;
const OLDER_CLAUDE = /^claude-(\d{1,2}(?:[.-]\d{1,2})?)-(haiku|sonnet|opus)(?=-|$)/;
const VERSIONED = /^(?<family>gpt-|o|gemini-|grok-|glm-|zai-glm-|deepseek-v|kimi-k|minimax-m|mimo-v|qwen-?|muse-(?:spark|ember|wonder)-|ling-|gemma-|llama-)(?<major>\d{1,2})(?:[.p-](?<minor>\d{1,2}))?(?<omni>o)?(?<tier>(?:-[a-z][a-z0-9]*|-[1-9]\d*[bet])*)(?<snapshot>-20\d{2}-\d{2}-\d{2}|-\d{4})?$/;
const GEMINI_ALIAS = /^(gemini-(?:flash|flash-lite|pro))-latest$/;
const MISTRAL_RELEASE = /^(mistral-(?:large|medium|small)|magistral-(?:medium|small)|ministral-\d+b|codestral|voxtral-(?:small|mini))-(latest|\d{4}|\d{1,2})$/;

function generationOf(id: string): ModelGeneration | undefined {
  const lower = id.toLowerCase();
  const start = lower.lastIndexOf('/') + 1;
  const route = /:(batch|free)$/.exec(lower)?.[0] ?? '';
  const namespace = route + '/' + id.slice(0, start);
  const leaf = lower.slice(start, lower.length - route.length);
  const bedrockPrefix = /^(?:[a-z]+\.)?anthropic\.(?=claude-)/.exec(leaf)?.[0] ?? '';
  const name = leaf.slice(bedrockPrefix.length);
  const claude = CLAUDE.exec(name.replace(OLDER_CLAUDE, 'claude-$2-$1'))?.groups;
  if (claude) {
    const { family, major, minor, date, alias } = claude;
    return {
      family: namespace + bedrockPrefix + family,
      version: [Number(major), Number(minor ?? 0), date ? 0 : alias ? 1 : 2, Number(date ?? 0)],
    };
  }

  const alias = GEMINI_ALIAS.exec(name);
  if (alias) return { family: namespace + alias[1], version: [0, 1] };
  if (name === 'gemini-pro') return { family: namespace + name, version: [0] };

  const mistral = MISTRAL_RELEASE.exec(name);
  if (mistral) {
    // Prefer an explicit generation, then the rolling alias, then dated snapshots.
    const release = mistral[2]!;
    const rank = release === 'latest' ? 1 : release.length === 4 ? 0 : 2;
    return { family: namespace + mistral[1], version: [rank, Number(release) || 0] };
  }

  const model = VERSIONED.exec(name)?.groups;
  if (!model) return undefined;
  const { family: line, major, minor, omni, tier = '', snapshot } = model;
  if (!line || (omni && line !== 'gpt-')) return undefined;
  const preview = tier.endsWith('-preview');
  const family = line.replace(/-$/, '') + (preview ? tier.slice(0, -'-preview'.length) : tier);
  return {
    family: namespace + family,
    version: [
      Number(major), Number(minor ?? 0), preview ? 0 : 1,
      snapshot ? 0 : 1, Number(snapshot?.replaceAll('-', '') ?? 0),
    ],
  };
}

function isNewer(candidate: ModelGeneration, existing: ModelGeneration): boolean {
  for (let i = 0; i < Math.max(candidate.version.length, existing.version.length); i++) {
    const difference = (candidate.version[i] ?? 0) - (existing.version[i] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/** Partition the catalog in provider order. The picker pins the active model separately. */
export function splitModelCatalog<T extends { id: string }>(provider: string, models: readonly T[]): {
  latest: T[];
  more: T[];
} {
  if (provider === 'ollama') return { latest: [...models], more: [] };

  const candidates = models.map(model => ({ model, generation: generationOf(model.id) }));
  const latestByFamily = new Map<string, { model: T; generation: ModelGeneration }>();
  for (const { model, generation } of candidates) {
    if (!generation) continue;
    const existing = latestByFamily.get(generation.family);
    if (!existing || isNewer(generation, existing.generation)) {
      latestByFamily.set(generation.family, { model, generation });
    }
  }

  const latest: T[] = [];
  const more: T[] = [];
  for (const { model, generation } of candidates) {
    const isLatest = !generation || latestByFamily.get(generation.family)?.model === model;
    (isLatest ? latest : more).push(model);
  }
  return { latest, more };
}

export function buildModelPickerPages<T extends { id: string }>(
  provider: string,
  models: readonly T[],
  toItem: (model: T) => SelectItem,
  pinned: SelectItem[] = [],
  currentModelId?: string,
) {
  const { latest, more } = splitModelCatalog(provider, models);
  const notCurrent = (model: T) => model.id !== currentModelId;
  const items = [...pinned, ...latest.filter(notCurrent).map(toItem)];
  const remaining = more.filter(notCurrent).map(toItem);
  const moreItem: SelectItem = { value: '__more__', label: `More models (${remaining.length})` };
  const backItem: SelectItem = { value: '__back__', label: 'Back to model list' };
  if (remaining.length > 0) {
    // Keep More visible on the first page of large catalogs.
    items.splice(items.length < MODEL_PICKER_PAGE_SIZE ? items.length : pinned.length, 0, moreItem);
  }
  return { items, moreItems: [backItem, ...remaining], moreItem, backItem };
}
