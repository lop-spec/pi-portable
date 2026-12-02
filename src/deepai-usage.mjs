import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const amount = value => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const n = Number(value);
  return String(value).trim() !== '' && Number.isFinite(n) && n >= 0 ? String(value).trim() : null;
};

export async function readDeepAIUsage(agentDir, { load = url => import(url), now = () => new Date().toISOString() } = {}) {
  const directory = path.join(agentDir, 'extensions', 'deepai-code');
  if (!fs.existsSync(path.join(directory, 'local.mjs'))) return { configured: false, models: {} };
  const local = await load(pathToFileURL(path.join(directory, 'local.mjs')).href);
  if (!local.readConfig()) return { configured: false, models: {} };
  const models = Object.fromEntries(local.modelCatalog().map(model => [model.id, {
    perRequest: amount(model.theosPerRequest), perSecond: amount(model.theosPerSecond),
  }]));
  try {
    const { rpcRequest } = await load(pathToFileURL(path.join(directory, 'rpc.mjs')).href);
    const { status } = await rpcRequest('deepai.account', { action: 'status', refresh: true }, 'providers:manage');
    return { configured: true, unit: 'Theos', models, signedIn: status.signedIn,
      balance: status.signedIn ? amount(status.allowance?.balance) : null,
      stale: status.allowanceStale === true, refreshAt: status.allowance?.refreshAt ?? null, checkedAt: now(),
      error: !status.signedIn ? '请先登录 DeepAI' : !status.allowance || status.allowanceStale ? '余额暂未更新' : null,
    };
  } catch {
    // Do not send account identity, runtime tokens or raw provider errors to the UI.
    return { configured: true, unit: 'Theos', models, balance: null, stale: true, checkedAt: now(), error: '余额查询失败' };
  }
}
