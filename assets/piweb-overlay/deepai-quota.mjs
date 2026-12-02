export function quotaNumber(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const n = Number(value);
  if (String(value).trim() === '' || !Number.isFinite(n) || n < 0) return null;
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 5 }).format(n);
}
export function deepAIProviderQuota(usage) {
  if (!usage) return { text: '余额查询中…', title: '正在读取 DeepAI 账号请求额度' };
  const balance = quotaNumber(usage.balance);
  if (balance !== null) return {
    text: `余额 ${balance} Theos${usage.stale ? '（待更新）' : ''}`,
    title: `DeepAI 请求额度余额；每次模型请求按右侧标价消耗，不是按整轮对话计费。${usage.stale ? '当前为上次余额，最新查询未成功。' : ''}`,
  };
  return { text: usage.signedIn === false ? '未登录' : '余额暂不可用', title: usage.error || 'DeepAI 暂未返回余额；不是余额为 0' };
}
export function deepAIModelQuota(usage, id) {
  const model = usage?.models?.[id];
  const cost = quotaNumber(model?.perRequest);
  const second = quotaNumber(model?.perSecond);
  if (cost === null) return { text: '单价—', title: 'DeepAI 尚未提供此模型的每请求消耗，不视为免费' };
  return {
    text: `${cost} /次${second !== null && Number(model.perSecond) > 0 ? ` + ${second} /秒` : ''}`,
    title: `每次模型请求消耗 ${cost} Theos${second !== null && Number(model.perSecond) > 0 ? `，另计 ${second} Theos/秒` : ''}；一次 Agent 任务可能多次请求模型`,
  };
}
