import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { localFetch, memoryConnection } from './local-http.mjs';

// Same installed SDK and Codex transport for Pi Web Desktop and Freehand Desktop.
// Call once in each app's dedicated model/agent worker, before importing the SDK.
export async function configurePiTransport({ data, appHome, accountHomes, egress = 10808 }) {
  const agentDir = path.join(data, '.pi', 'agent');
  const cache = path.join(appHome, 'runtime-data');
  fs.mkdirSync(cache, { recursive: true });
  Object.assign(process.env, {
    NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
    PI_PORTABLE_HOME: appHome, PI_PORTABLE_DATA: cache, PI_CODING_AGENT_DIR: agentDir,
    PI_WEB_HOSTNAME: 'piweb.invalid', PI_DESKTOP_INTERNAL_BRIDGE: '1',
    PI_WEB_PASSWORD: '', CODEX_PROXY_PORT: '8794',
    CODEX_FOLLOW_SYSTEM_PROXY: '0', CODEX_UPSTREAM_PROXY_HOST: '127.0.0.1',
    CODEX_UPSTREAM_PROXY_PORT: String(egress), CODEX_EGRESS_FALLBACK_PORTS: '',
    // No discovery through the old runtime and no direct fallback on offline startup.
    CODEX_EGRESS_STATE_FILE: path.join(cache, 'unused-egress-state.json'),
  });
  const codexFetchKey = Symbol.for('pi-web.desktop.codex-fetch');
  registerHooks({ load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (/\/pi-coding-agent\/dist\/core\/settings-manager\.js$/u.test(url)) {
      const source = Buffer.from(loaded.source).toString('utf8');
      const anchor = 'return this.settings.transport ?? "auto";';
      if (source.split(anchor).length !== 2) throw new Error('Pi SDK transport contract changed');
      return { ...loaded, source: source.replace(anchor, 'return "sse";') };
    }
    if (!/\/pi-ai\/dist\/api\/openai-codex-responses\.js$/u.test(url)) return loaded;
    const source = Buffer.from(loaded.source).toString('utf8');
    const fetchAnchor = '(options?.fetch ?? globalThis.fetch)(resolveCodexUrl(model.baseUrl), {';
    const transportAnchor = 'const transport = options?.transport || "auto";';
    if (source.split(fetchAnchor).length !== 2 || source.split(transportAnchor).length !== 2) {
      throw new Error('Pi SDK Codex transport contract changed');
    }
    return { ...loaded, source: source.replace(fetchAnchor, 'globalThis[Symbol.for("pi-web.desktop.codex-fetch")](resolveCodexUrl(model.baseUrl), {')
      .replace(transportAnchor, 'const transport = "sse";') };
  } });
  // Reuse existing local auth files, but isolate the desktop bridge's mutable cache and logs.
  process.env.CODEX_ACCOUNT_HOMES = accountHomes || path.join(cache, 'not-configured');
  const { codexHttpServer } = await import('../bridge/codex-responses-proxy.mjs');
  const bridge = { createConnection: memoryConnection(codexHttpServer) };
  globalThis[codexFetchKey] = (input, init) => {
    const url = new URL(input);
    if (url.origin !== 'http://127.0.0.1:8794' || url.pathname !== '/v1/codex/responses') {
      throw new Error('桌面版 Codex 仅使用本机登录和已配置代理');
    }
    return localFetch(input, init, bridge);
  };
  const originalFetch = globalThis.fetch.bind(globalThis);
  function fetchRoute(input, init) {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.origin === 'http://127.0.0.1:8794' ? localFetch(input, init, bridge) : originalFetch(input, init);
  }
  return { agentDir, cache, fetchRoute };
}
