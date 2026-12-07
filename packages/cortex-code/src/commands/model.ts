import { SelectList, Text, Container, type SelectItem } from '@earendil-works/pi-tui';
import type { Command, CommandSession } from './index.js';
import { compactContext } from './compact.js';
import { selectListTheme } from '../tui/theme.js';
import { OverlayBox } from '../tui/overlay-box.js';
import { detectOllama, getOllamaContextWindow } from '../providers/ollama.js';
import { splitModelCatalog } from '../providers/model-picker-catalog.js';
import { log } from '../logger.js';

// ---------------------------------------------------------------------------
// /model - Switch primary model (current provider)
// ---------------------------------------------------------------------------

export const modelCommand: Command = {
  name: 'model',
  description: 'Switch primary model',
  handler: async (session) => {
    const agent = session.getAgent();
    const app = session.getApp();
    if (!agent || !app) return;

    const provider = session.getProvider();
    const currentModelId = session.getModelId();
    await showModelPicker(session, provider, currentModelId, 'primary');
  },
};

// ---------------------------------------------------------------------------
// /provider - Switch provider, then pick a primary model
// ---------------------------------------------------------------------------

export const providerCommand: Command = {
  name: 'provider',
  description: 'Switch provider and model',
  handler: async (session) => {
    const agent = session.getAgent();
    const app = session.getApp();
    if (!agent || !app) return;

    const store = session.getCredentialStore();
    const credFile = await store.load();
    const providerIds = Object.keys(credFile.providers);
    const currentProvider = session.getProvider();
    const currentModelId = session.getModelId();

    // Auto-detect running Ollama and include it even without a credential entry
    if (!providerIds.includes('ollama')) {
      const entry = await session.getCredentialStore().getProvider('ollama');
      const ollama = await detectOllama({ baseUrl: entry?.baseUrl, apiKey: entry?.apiKey });
      if (ollama.running && ollama.models.length > 0) {
        providerIds.push('ollama');
      }
    }

    if (providerIds.length === 0) {
      app.transcript.addNotification('Provider', 'No providers configured. Use /login to add one.');
      return;
    }

    // Show provider picker with current model info next to each
    const items: SelectItem[] = providerIds.map(id => {
      const isCurrent = id === currentProvider;
      return {
        value: id,
        label: isCurrent ? `${id}` : id,
        description: isCurrent ? `${currentModelId} \u2190 current` : '',
      };
    });

    const list = new SelectList(items, Math.min(items.length, 8), selectListTheme);
    const overlayBox = new OverlayBox(list, 'Switch Provider');
    const handle = app.tui.showOverlay(overlayBox, {
      anchor: 'center',
      width: '55%',
      maxHeight: 12,
    });

    return new Promise<void>((resolve) => {
      list.onSelect = async (item) => {
        handle.hide();

        // Flow into primary model picker for the selected provider
        const selectedProvider = item.value;
        const modelId = selectedProvider === currentProvider ? currentModelId : '';
        await showModelPicker(session, selectedProvider, modelId, 'primary');
        app.focusEditor();
        resolve();
      };

      list.onCancel = () => {
        handle.hide();
        app.focusEditor();
        resolve();
      };
    });
  },
};

// ---------------------------------------------------------------------------
// /utility-model - Switch utility model (current provider)
// ---------------------------------------------------------------------------

export const utilityModelCommand: Command = {
  name: 'utility-model',
  description: 'Switch utility model',
  handler: async (session) => {
    const agent = session.getAgent();
    const app = session.getApp();
    if (!agent || !app) return;

    const provider = session.getProvider();
    const utilityModel = agent.getUtilityModel();
    // Only mark a model as current if the user explicitly overrode the utility model.
    // In auto mode, only the Auto option should show as current.
    const currentModelId = agent.isUtilityModelOverridden() ? utilityModel.modelId : '';
    await showModelPicker(session, provider, currentModelId, 'utility');
  },
};

// ---------------------------------------------------------------------------
// Shared: Model picker
// ---------------------------------------------------------------------------

async function showModelPicker(
  session: CommandSession,
  provider: string,
  currentModelId: string,
  tier: 'primary' | 'utility' = 'primary',
): Promise<void> {
  const app = session.getApp();
  if (!app) return;

  log.info('/model: fetching models', { provider });
  app.showStatusSpinner('Loading models...');

  // List models for the selected provider
  let models: Array<{ id: string; name: string; contextWindow: number }>;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    if (provider === 'ollama') {
      // Ollama models come from the local Ollama API, not pi-ai's registry
      const entry = await session.getCredentialStore().getProvider('ollama');
      const ollama = await detectOllama({ baseUrl: entry?.baseUrl, apiKey: entry?.apiKey });
      // Fetch context windows in parallel (fast local /api/show calls)
      const contextWindows = await Promise.all(
        ollama.models.map(m => getOllamaContextWindow(ollama.host, m.name, { apiKey: entry?.apiKey })),
      );
      models = ollama.models.map((m, i) => ({
        id: m.name,
        name: m.details?.parameter_size ? `${m.name} (${m.details.parameter_size})` : m.name,
        contextWindow: contextWindows[i] ?? 0,
      }));
    } else {
      const pm = session.getProviderManager();
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('timed out')), 10_000);
      });
      models = await Promise.race([pm.listModels(provider, { accountSpecific: true, includeAll: true }), timeoutPromise]);
    }
  } catch (err) {
    log.error('/model: listModels failed', { error: err instanceof Error ? err.message : String(err) });
    models = [];
  } finally {
    clearTimeout(timeout);
    app.hideStatusSpinner();
  }

  log.info('/model: got models', { count: models.length });

  if (models.length === 0) {
    app.transcript.addNotification(
      'Model',
      `Could not retrieve model list for ${provider}. Use --model <id> flag at startup.`,
    );
    app.focusEditor();
    return;
  }

  const toItem = (m: typeof models[number], isCurrent = false): SelectItem => {
    const ctxK = m.contextWindow > 0
      ? `${(m.contextWindow / 1000).toFixed(0)}k${provider === 'ollama' ? ' trained maximum' : ''}`
      : 'context unknown';
    return {
      value: m.id,
      label: isCurrent ? `${m.id} \u2190 current` : m.id,
      description: m.name === m.id ? ctxK : `${m.name} (${ctxK})`,
    };
  };
  const auto: SelectItem | undefined = tier === 'utility' ? {
    value: '__auto__',
    label: `Auto (${session.getAgent()?.getAutoResolvedUtilityModel().modelId ?? provider})${currentModelId ? '' : ' \u2190 current'}`,
  } : undefined;
  const current = models.find(model => model.id === currentModelId);
  const { latest, more } = splitModelCatalog(provider, models);
  const items: SelectItem[] = [];
  if (currentModelId) {
    items.push(toItem(current ?? { id: currentModelId, name: currentModelId, contextWindow: 0 }, true));
  }
  if (auto) items.push(auto);
  const pinnedCount = items.length;
  items.push(...latest.filter(model => model.id !== currentModelId).map(model => toItem(model)));

  const remaining = more.filter(model => model.id !== currentModelId).map(model => toItem(model));
  const moreItem: SelectItem = { value: '__more__', label: `More models (${remaining.length})` };
  const back: SelectItem = { value: '__back__', label: 'Back to model list' };
  if (remaining.length > 0) {
    // Keep More visible on the first page of large catalogs.
    items.splice(items.length < 12 ? items.length : pinnedCount, 0, moreItem);
  }

  const title = tier === 'utility' ? `${provider} Utility Models` : `${provider} Models`;
  const pick = (rows: SelectItem[], title: string, onEscape: SelectItem | null = null) =>
    new Promise<SelectItem | null>((resolve) => {
      const list = new SelectList(rows, Math.min(rows.length, 12), selectListTheme);
      const finish = (item: SelectItem | null) => {
        handle.hide();
        resolve(item);
      };
      const overlayBox = new OverlayBox(list, title, () => finish(null));
      const handle = app.tui.showOverlay(overlayBox, {
        anchor: 'center',
        width: '60%',
        maxHeight: 18,
      });
      list.onSelect = finish;
      list.onCancel = () => finish(onEscape);
    });

  let item = await pick(items, title);
  while (item === moreItem) {
    item = await pick([back, ...remaining], `${title} · More`, back);
    if (item === back) item = await pick(items, title);
  }
  app.focusEditor();

  const agent = session.getAgent();
  if (!item || !agent) return;
  if (tier === 'utility') {
    try {
      if (item === auto) {
        await session.resetUtilityModel();
        const resolved = agent.getUtilityModel();
        app.transcript.addNotification('Model', `Utility model reset to auto (${resolved.modelId}).`);
      } else {
        await session.setUtilityModel(item.value);
        app.transcript.addNotification('Model', `Utility model set to ${item.value}.`);
      }
    } catch (err) {
      app.transcript.addNotification('Model Error', `Failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }

  // Local allocation can change outside Cortex. Reselecting refreshes it.
  if (provider !== 'ollama' && item.value === currentModelId && provider === session.getProvider()) return;

  const selectedModel = models.find(m => m.id === item.value);
  const currentTokens = agent.contextUsage.tokens;
  if (selectedModel && selectedModel.contextWindow > 0 && currentTokens > selectedModel.contextWindow) {
    await showModelSwitchWarning(session, provider, item.value, currentTokens, selectedModel.contextWindow);
  } else {
    await doModelSwitch(session, provider, item.value);
  }
}

// ---------------------------------------------------------------------------
// Shared: Model switch warning
// ---------------------------------------------------------------------------

async function showModelSwitchWarning(
  session: CommandSession,
  provider: string,
  modelId: string,
  currentTokens: number,
  newContextWindow: number,
): Promise<void> {
  const app = session.getApp();
  if (!app) return;

  const currentK = (currentTokens / 1000).toFixed(1);
  const newK = (newContextWindow / 1000).toFixed(0);

  const warningItems: SelectItem[] = [
    { value: 'compact-first', label: 'Run /compact first, then switch' },
    { value: 'switch-anyway', label: 'Switch anyway (compaction will trigger automatically)' },
    { value: 'cancel', label: 'Cancel' },
  ];

  const container = new Container();
  container.addChild(new Text(
    `Current context usage (${currentK}k tokens) exceeds the new model's context window (${newK}k).`,
    0, 0,
  ));
  container.addChild(new Text('', 0, 0));

  const warningList = new SelectList(warningItems, 3, selectListTheme);
  container.addChild(warningList);

  const overlayBox = new OverlayBox(container, 'Warning');
  const warningHandle = app.tui.showOverlay(overlayBox, {
    anchor: 'center',
    width: '65%',
    maxHeight: 12,
  });

  return new Promise<void>((resolve) => {
    warningList.onSelect = async (choice) => {
      warningHandle.hide();
      app.focusEditor();
      await applySwitchWarningChoice(session, choice.value, provider, modelId);
      resolve();
    };

    warningList.onCancel = () => {
      warningHandle.hide();
      app.focusEditor();
      resolve();
    };
  });
}

/**
 * What a choice in the context-window warning does. Compacting first goes
 * through compactNow, which keeps the recent messages and changes nothing
 * if it fails; the switch happens either way.
 */
export async function applySwitchWarningChoice(
  session: Pick<CommandSession, 'getAgent' | 'getApp' | 'getProvider' | 'runCancellable' | 'switchModel' | 'switchProvider'>,
  choice: string,
  provider: string,
  modelId: string,
): Promise<void> {
  switch (choice) {
    case 'compact-first':
      await compactContext(session);
      await doModelSwitch(session, provider, modelId);
      break;
    case 'switch-anyway':
      await doModelSwitch(session, provider, modelId);
      break;
    case 'cancel':
      break;
  }
}

// ---------------------------------------------------------------------------
// Shared: Execute model switch
// ---------------------------------------------------------------------------

async function doModelSwitch(
  session: Pick<CommandSession, 'getApp' | 'getProvider' | 'switchModel' | 'switchProvider'>,
  provider: string,
  modelId: string,
): Promise<void> {
  const app = session.getApp();
  if (!app) return;

  // The footer shows the new model; only a failure needs saying.
  try {
    if (provider !== session.getProvider()) {
      await session.switchProvider(provider, modelId);
    } else {
      await session.switchModel(modelId);
    }
  } catch (err) {
    app.transcript.addNotification(
      'Model Error',
      `Failed to switch: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
