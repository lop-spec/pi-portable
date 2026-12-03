import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const modelKey = model => `${model.provider}/${model.id}`;

// Use the same installed SDK as the desktop and the same resolution order for
// enabledModels. No parallel provider catalogue, base URLs or login data.
export function createFreehandModelRuntime({ packageRoot, agentDir, loadSdk }) {
  let shared;
  const modules = loadSdk || (async () => Promise.all(['pi-coding-agent', 'pi-ai'].map(name =>
    import(pathToFileURL(path.join(packageRoot, 'node_modules', '@earendil-works', name, 'dist', 'index.js')).href))));
  async function services() {
    const [sdk, ai] = await modules();
    // The agent directory as cwd loads global provider extensions but never
    // imports plugins from a project path supplied by a model or the guest.
    const state = await sdk.createAgentSessionServices({ cwd: agentDir, agentDir });
    return { sdk, ai, ...state };
  }
  function load() {
    if (!shared) {
      shared = services().catch(error => { shared = undefined; throw error; });
    }
    return shared;
  }
  async function scope(state, signal) {
    const { sdk, modelRuntime, settingsManager } = state;
    const available = await modelRuntime.getAvailable(undefined, { signal });
    const enabled = settingsManager.getEnabledModels()?.filter(pattern => pattern.trim());
    if (!enabled?.length) return available.map(model => ({ model }));
    const { scopedModels } = await sdk.resolveModelScopeWithDiagnostics(enabled, { getAvailable: async () => available });
    return scopedModels.length ? scopedModels : available.map(model => ({ model }));
  }
  function selectedThinking(state, entry, requested) {
    const { settingsManager, ai } = state;
    const { model } = entry;
    const preferred = entry.thinkingLevel ?? settingsManager.getModelThinkingLevel(model.provider, model.id) ?? settingsManager.getDefaultThinkingLevel() ?? 'medium';
    return ai.clampThinkingLevel(model, requested || preferred);
  }
  return {
    async catalog(signal) {
      // Recreate services on model-list reload so Pi additions, removals and
      // changed credentials/settings are reflected without a second setup.
      const state = await services();
      const current = await scope(state, signal);
      shared = Promise.resolve(state);
      const { settingsManager, ai } = state;
      const key = `${settingsManager.getDefaultProvider()}/${settingsManager.getDefaultModel()}`;
      const defaultModel = current.find(row => modelKey(row.model) === key) || current[0];
      return {
        object: 'list', default_model: defaultModel && modelKey(defaultModel.model),
        default_effort: defaultModel && selectedThinking(state, defaultModel),
        data: current.map(entry => {
          const { model } = entry;
          return { object: 'model', id: modelKey(model), name: model.name || model.id, owned_by: model.provider,
            context_window: model.contextWindow, input_modalities: model.input, reasoning_efforts: ai.getSupportedThinkingLevels(model),
            default_effort: selectedThinking(state, entry) };
        }),
      };
    },
    async request(body, sessionId, signal) {
      const state = await load();
      const { modelRuntime, settingsManager } = state;
      // enabledModels controls the picker, not whether a saved session may
      // continue to use a configured model. The runtime resolves its auth.
      const model = modelRuntime.getModels().find(candidate => modelKey(candidate) === body.model);
      if (!model) return undefined;
      const entry = { model };
      return { model, open(context, onResponse) {
        const retry = settingsManager.getProviderRetrySettings();
        const idle = settingsManager.getHttpIdleTimeoutMs();
        const effort = selectedThinking(state, entry, body.reasoning?.effort);
        const options = { signal, sessionId, transport: settingsManager.getTransport(), thinkingBudgets: settingsManager.getThinkingBudgets(),
          timeoutMs: retry.timeoutMs ?? (idle === 0 ? 2147483647 : idle), websocketConnectTimeoutMs: settingsManager.getWebSocketConnectTimeoutMs(),
          maxRetries: retry.maxRetries, maxRetryDelayMs: retry.maxRetryDelayMs, onResponse, reasoning: effort,
          ...(Number.isSafeInteger(body.max_output_tokens) && body.max_output_tokens > 0 && { maxTokens: body.max_output_tokens }),
          ...(['auto', 'none', 'required'].includes(body.tool_choice) && { toolChoice: body.tool_choice }),
        };
        return modelRuntime.streamSimple(model, context, options);
      } };
    },
  };
}
