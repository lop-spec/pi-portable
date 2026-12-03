// Acceptance contract: run with the actual Pi runtime; no provider requests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
const host = process.env.PI_TEST_HOST;
const candidate = process.env.PI_ASYNC_TEST_DIR;
assert.ok(host && candidate, 'PI_TEST_HOST and PI_ASYNC_TEST_DIR required');
const require = createRequire(path.join(host, 'package.json'));
const { createJiti } = require('jiti');
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false, alias: {
  '@earendil-works/pi-coding-agent': path.join(host, 'dist/index.js'),
  '@earendil-works/pi-ai': path.join(host, 'node_modules/@earendil-works/pi-ai/dist/compat.js'),
} });
const mod = await jiti.import(path.join(candidate, 'index.ts'));
const { loadExtensions } = await import(pathToFileURL(path.join(host, 'dist/core/extensions/loader.js')));
const loaded = await loadExtensions([path.join(candidate, 'index.ts')], process.cwd());
assert.deepEqual(loaded.errors, [], 'real host must load the extension');
assert.equal(loaded.extensions.length, 1);
for (const thinkingMode of ['auto', '', true, null]) assert.throws(() => mod.parseConfig({ ...mod.readConfig(''), thinkingMode }), /Invalid async compaction config/);
const expectedConfig = { enabled: true, startTokens: 800000, thinkingLevel: 'high', thinkingMode: 'request', cachedSummary: true, timeoutMs: 300000,
  providers: Object.fromEntries([
    ['pi-chatgpt-web','chatgpt-web-instant','high'],['pi-qwen-web','qwen-web-max','high'],
    ['pi-mimo-web','mimo-web-pro','high'],['pi-gemini-web','gemini-web-3.8-flash','high'],
    ['pi-kimi-web','kimi-web-instant','high'],['pi-stepfun-web','stepfun-web-3.7-flash','high'],
    ['pi-deepseek-web','deepseek-web-chat','high'],['pi-zai-web','zai-web-glm-5.3-flash','high'],
  ].map(([provider,summaryModel,thinkingLevel]) => [provider,{summaryModel,thinkingLevel}])) };
assert.deepEqual(mod.readConfig(''), expectedConfig);
for (const window of [0, 272000, 1000000]) {
  assert.equal(mod.startBlocker({ tokens: 799999, contextWindow: window }, expectedConfig), 'below_threshold');
  assert.equal(mod.startBlocker({ tokens: 800000, contextWindow: window }, expectedConfig), undefined);
  assert.equal(mod.startBlocker({ tokens: 900000, contextWindow: window }, expectedConfig), undefined);
}
for (const providers of [[], { x: { thinkingLevel: 'pro' } }, { x: { summaryModel: '' } }, { x: null }]) assert.throws(() => mod.parseConfig({ ...mod.readConfig(''), providers }), /Invalid async compaction config/);
assert.equal(mod.startBlocker({ tokens: null, contextWindow: 0 }, expectedConfig), 'context_unknown');
assert.throws(() => mod.parseConfig({ enabled: true, startTokens: 0, thinkingLevel: 'low', timeoutMs: 300000 }));
assert.throws(() => mod.parseConfig({ enabled: true, startTokens: 128000, thinkingLevel: 'off', timeoutMs: 300000 }));
{ // Instance-specific thinking is retained; its legacy watermark is ignored.
  const agentDir = fs.mkdtempSync(path.join(process.env.TEMP || '.', 'async-override-'));
  assert.deepEqual(mod.readConfig(agentDir), mod.readConfig(''), 'no override file: shared defaults');
  fs.writeFileSync(path.join(agentDir, mod.INSTANCE_CONFIG), JSON.stringify({ thinkingLevel: 'max', startTokens: 400000 }));
  assert.deepEqual(mod.readConfig(agentDir), { ...expectedConfig, thinkingLevel: 'max' });
  fs.writeFileSync(path.join(agentDir, mod.INSTANCE_CONFIG), JSON.stringify({ thinkingLevel: 'pro' }));
  assert.throws(() => mod.readConfig(agentDir), /Invalid async compaction config/);
  fs.rmSync(agentDir, { recursive: true });
}
const entries = [
  { id: 'done', type: 'message', message: { role: 'user', content: 'old' } },
  { id: 'inflight', type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call1', name: 'read', arguments: {} }] } },
];
assert.deepEqual(mod.completedPrefix(entries, 'call1'), entries.slice(0, 1));
assert.throws(() => mod.completedPrefix(entries, 'missing'));
console.log('PASS: actual host loading, independent inclusive 800K, invalid-config rejection, completed-prefix isolation');
const { createHash } = await import('node:crypto');
const manifest = JSON.parse(fs.readFileSync(path.join(candidate, 'upstream-integrity.json'), 'utf8'));
for (const [file, hash] of Object.entries(manifest.sha256)) assert.equal(createHash('sha256').update(fs.readFileSync(path.join(candidate, 'upstream', file))).digest('hex'), hash, `reviewed upstream content: ${file}`);
const sdk = await import(pathToFileURL(path.join(host, 'dist/index.js')));
const piAI = await import(pathToFileURL(path.join(host, 'node_modules/@earendil-works/pi-ai/dist/compat.js')));
const model = { ...piAI.getModel('openai', 'gpt-5'), contextWindow: 1000000, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } };
assert.ok(model.id && piAI.getSupportedThinkingLevels(model).includes('low'));
const tick = () => new Promise(r => setTimeout(r, 10));
const until = async (fn, label) => { for (let i = 0; i < 100; i++) { if (fn()) return; await tick(); } throw Error(`Timeout: ${label}`); };
const deployedConfig = mod.readConfig();
// Use a smaller test watermark to exercise the same lifecycle without provider requests.
const config = { ...deployedConfig, thinkingMode: 'fixed', thinkingLevel: 'low', startTokens: 128000 };
function fixture({ tokens = 128000, claimed = false, empty = false, idle = false, queued = false, build, configOverride = {}, persistedEntries, registry } = {}) {
  let serial = 0;
  const branch = persistedEntries ? [...persistedEntries] : [];
  const add = data => { const entry = { ...data, id: String(++serial).padStart(8, '0'), parentId: branch.at(-1)?.id ?? null, timestamp: new Date().toISOString() }; branch.push(entry); return entry; };
  if (persistedEntries) serial = 10000;
  const message = (role, content) => add({ type: 'message', message: { role, content, timestamp: Date.now(), ...(role === 'assistant' ? { api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } : {}) } });
  if (!persistedEntries) {
    add({ type: 'thinking_level_change', thinkingLevel: 'xhigh' });
    if (!empty) for (let n = 0; n < 8; n++) { message('user', `Request ${n}. ` + 'Completed historical context. '.repeat(60)); message('assistant', [{ type: 'text', text: `Finished ${n}. ` + 'Preserve confirmed results. '.repeat(40) }]); }
    message('user', 'Execute current work.');
    if (claimed) add({ type: 'custom', customType: mod.FIRST_JOB_MARKER, data: {} });
  }
  let call = 0;
  function nextTool() { const id = `tool-${++call}-${serial}`; message('assistant', [{ type: 'toolCall', id, name: 'fixture', arguments: {} }]); return { toolCallId: id, toolName: 'fixture', args: {} }; }
  const currentTool = nextTool();
  const handlers = new Map(), logs = [], requests = [], sent = [], errors = [];
  let aborts = 0, compacts = 0, synchronousFallbacks = 0, resolveBuild;
  const pendingBuild = new Promise(r => { resolveBuild = r; });
  const settings = { enabled: true, reserveTokens: 4096, keepRecentTokens: 128 };
  const ctx = {
    cwd: process.cwd(), model, hasUI: false, isProjectTrusted: () => false, modelRegistry: registry,
    isIdle: () => idle, hasPendingMessages: () => queued,
    signal: new AbortController().signal,
    getContextUsage: () => ({ tokens, contextWindow: model.contextWindow }),
    sessionManager: { getSessionId: () => 'fixture-session', getEntries: () => [...branch], getBranch: () => [...branch] },
    abort: () => { aborts++; idle = true; },
    compact: ({ onError }) => { compacts++; void (async () => {
      const result = await emit('session_before_compact', { preparation: { settings }, branchEntries: [...branch], reason: 'manual', signal: new AbortController().signal });
      if (!result?.compaction) { synchronousFallbacks++; return; }
      const c = result.compaction;
      const entry = add({ type: 'compaction', ...c, fromHook: true });
      await emit('session_compact', { compactionEntry: entry, fromExtension: true, reason: 'manual' });
    })().catch(e => { errors.push(e); onError(e); }); },
  };
  const pi = { on: (name, fn) => { const list = handlers.get(name) ?? []; list.push(fn); handlers.set(name, list); }, registerCommand: () => {}, appendEntry: (customType, data) => add({ type: 'custom', customType, data }), sendUserMessage: text => sent.push(text) };
  async function emit(name, event = {}) { for (const fn of handlers.get(name) ?? []) { const result = await fn(event, ctx); if (result !== undefined) return result; } }
  const builder = async (prep, m, c, level, signal, compactFn) => {
    assert.equal(compactFn, mod.compactWithInstructions, 'async adapter must pass its scoped all-branch summary delegate');
    requests.push({ prep, model: m, level, signal });
    if (build) return build(prep, m, c, level, signal);
    await pendingBuild;
    return { summary: 'Verified historical summary.', firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore, usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, details: {} };
  };
  mod.install(pi, { config: { ...config, ...configOverride }, log: e => logs.push(e), build: builder, settings: () => settings });
  return { branch, currentTool, ctx, handlers, logs, requests, sent, errors, emit, nextTool, message, add, finish: () => resolveBuild(), setTokens: n => { tokens = n; }, setIdle: x => { idle = x; }, setQueued: x => { queued = x; }, metrics: () => ({ aborts, compacts, synchronousFallbacks }) };
}
{
  for (const tokens of [2000, 128000, 799999]) {
    const f = fixture({ tokens, configOverride: deployedConfig });
    await f.emit('tool_execution_start', f.currentTool);
    assert.equal(f.requests.length, 0, 'deployed defaults: first tool cannot bypass 800K');
    assert.ok(f.logs.some(e => e.event === 'skipped' && e.reason === 'below_threshold'));
  }
  const due = fixture({ tokens: 800000, configOverride: deployedConfig });
  await due.emit('tool_execution_start', due.currentTool);
  assert.equal(due.requests.length, 1);
  assert.equal(due.requests[0].level, 'xhigh', 'without a captured request, freeze the current snapshot selection; main thinking is untouched');
  assert.equal(due.logs.find(e => e.event === 'trigger').reason, 'watermark');
  await due.emit('session_shutdown'); due.finish();
  console.log('PASS: deployed 800K policy, no first-tool bypass, exact inclusive trigger');
}
{
  // Web-model sessions summarize with their provider's configured target (5.6 Sol at high)
  // through that provider's own stream handler; other providers keep the defaults above.
  const summary = { ...model, id: 'summary-model' }, marker = { routed: true };
  const custom = () => marker;
  const registry = { find: (p, id) => (p === model.provider && id === 'summary-model' ? summary : undefined), getRegisteredProviderConfig: p => (p === model.provider ? { streamSimple: custom } : undefined) };
  const f = fixture({ registry, configOverride: { providers: { [model.provider]: { summaryModel: 'summary-model', thinkingLevel: 'high' } } } });
  await f.emit('tool_execution_start', f.currentTool);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].model, summary, 'the configured summary model, not the session model');
  assert.equal(f.requests[0].level, 'high');
  const request = f.logs.find(e => e.event === 'request');
  assert.deepEqual([request.model, request.sessionModel, request.stream], [model.provider + '/summary-model', model.provider + '/' + model.id, 'provider']);
  assert.equal(mod.summaryStream(summary, { messages: [] }, {}), marker, 'summary requests reach the provider handler, not the global registry');
  const missing = fixture({ registry: { find: () => undefined }, configOverride: { providers: { [model.provider]: { summaryModel: 'gone' } } } });
  await missing.emit('tool_execution_start', missing.currentTool);
  assert.equal(missing.requests.length, 0, 'an unregistered summary model never falls back silently');
  f.finish(); missing.finish();
}
{
  // Request mode overrides the provider's legacy fixed level, not its summary model.
  const summary = { ...model, id: 'request-summary' };
  const providers = { [model.provider]: { summaryModel: summary.id, thinkingLevel: 'high' } };
  const registry = { find: (p, id) => p === model.provider && id === summary.id ? summary : undefined };
  const background = fixture({ registry, configOverride: { thinkingMode: 'request', providers } });
  await background.emit('tool_execution_start', background.currentTool);
  assert.equal(background.requests.length, 1);
  assert.equal(background.requests[0].model, summary);
  assert.equal(background.requests[0].level, 'xhigh', 'request snapshot wins over provider fixed high');
  const done = { summary: 'request level retained', firstKeptEntryId: 'x', tokensBefore: 500000, details: {} };
  const manual = fixture({ registry, configOverride: { thinkingMode: 'request', providers }, build: async () => done });
  const preparation = { tokensBefore: 500000, messagesToSummarize: [], turnPrefixMessages: [] };
  const out = await manual.emit('session_before_compact', { preparation, reason: 'manual', signal: new AbortController().signal });
  assert.equal(out?.compaction, done);
  assert.equal(manual.requests[0].model, summary);
  assert.equal(manual.requests[0].level, 'xhigh', 'manual compaction retains request level too');
  const unsupported = { ...summary, reasoning: false };
  const noDowngrade = fixture({ registry: { find: () => unsupported }, configOverride: { thinkingMode: 'request', providers }, build: async () => done });
  const refused = await noDowngrade.emit('session_before_compact', { preparation, reason: 'manual', signal: new AbortController().signal });
  assert.equal(refused?.cancel, true);
  assert.match(refused?.errorMessage, /未降档，原历史保留/);
  assert.equal(noDowngrade.requests.length, 0, 'unsupported request level is never silently downgraded');
  background.finish();
  console.log('PASS: request-level priority over provider fixed level; summary model routing and unsupported-level refusal');
}
{
  // Legacy provider-specific and first-tool fields cannot create another watermark.
  const web = { providers: { [model.provider]: { startTokens: 1, firstToolCompaction: true } } };
  const early = fixture({ tokens: 2000, configOverride: web });
  await early.emit('tool_execution_start', early.currentTool);
  assert.equal(early.requests.length, 0, 'first-tool and provider override cannot bypass watermark');
  assert.ok(early.logs.some(e => e.event === 'skipped' && e.reason === 'below_threshold'));
  const mid = fixture({ tokens: 127999, configOverride: web });
  await mid.emit('tool_execution_start', mid.currentTool);
  assert.equal(mid.requests.length, 0, 'one token below the shared test watermark');
  const due = fixture({ tokens: 128000, configOverride: web });
  await due.emit('tool_execution_start', due.currentTool);
  assert.equal(due.requests.length, 1, 'starts at the shared test watermark');
  assert.equal(due.logs.find(e => e.event === 'trigger').reason, 'watermark');
  early.finish(); mid.finish(); due.finish();
}
{
  // A native compaction (overflow/threshold) of a web-model session also summarizes with the
  // provider target; agent models, custom instructions and failures stay with Pi's own summary.
  const summary = { ...model, id: 'summary-model' };
  const registry = { find: (p, id) => (p === model.provider && id === 'summary-model' ? summary : undefined), getRegisteredProviderConfig: () => undefined };
  const web = { providers: { [model.provider]: { summaryModel: 'summary-model', thinkingLevel: 'high', startTokens: 400000, firstToolCompaction: false } } };
  const done = { summary: 'routed', firstKeptEntryId: 'x', tokensBefore: 500000, usage: { input: 1, output: 1 } };
  const routed = fixture({ registry, configOverride: web, build: async () => done });
  const out = await routed.emit('session_before_compact', { preparation: { tokensBefore: 500000 }, reason: 'overflow', signal: new AbortController().signal });
  assert.equal(out?.compaction, done, 'the routed summary replaces the native one');
  assert.equal(routed.requests[0].model, summary); assert.equal(routed.requests[0].level, 'high');
  assert.ok(routed.logs.some(e => e.event === 'native-routed-request' && e.nativeReason === 'overflow'));
  const agent = fixture({ registry, build: async () => done });
  assert.equal(await agent.emit('session_before_compact', { preparation: { tokensBefore: 500000 }, reason: 'overflow' }), undefined, 'agent models keep native compaction');
  assert.equal(agent.requests.length, 0); assert.ok(agent.logs.some(e => e.event === 'native-fallback'));
  const custom = fixture({ registry, configOverride: web, build: async () => done });
  assert.equal(await custom.emit('session_before_compact', { preparation: { tokensBefore: 500000 }, reason: 'manual', customInstructions: 'focus on X' }), undefined);
  assert.equal(custom.requests.length, 0);
  const broken = fixture({ registry, configOverride: web, build: async () => { throw new Error('web down'); } });
  assert.deepEqual(await broken.emit('session_before_compact', { preparation: { tokensBefore: 500000 }, reason: 'threshold' }), { cancel: true, errorMessage: '压缩摘要失败；未降档，原历史保留。请查看 async-compaction 日志。' }, 'a failed routed summary must not silently use the main thinking level');
  assert.ok(broken.logs.some(e => e.event === 'native-routed-failed' && /web down/.test(e.error)));
}
{
  const f = fixture();
  assert.equal(f.handlers.has('turn_end'), true);
  await f.emit('tool_execution_start', f.currentTool); assert.equal(f.requests.length, 1, 'tool starts at waterline');
  assert.equal(f.requests[0].model, model); assert.equal(f.requests[0].level, 'low');
  assert.equal(f.branch.find(e => e.type === 'thinking_level_change').thinkingLevel, 'xhigh');
  assert.ok(!JSON.stringify(f.requests[0].prep).includes(f.currentTool.toolCallId), 'in-flight call is excluded from summary input');
  await f.emit('tool_execution_start', f.currentTool); assert.equal(f.requests.length, 1, 'one job while pending');
  const newUser = f.message('user', 'NEW_MESSAGE_MUST_SURVIVE');
  f.setTokens(2000); f.finish(); await until(() => f.logs.some(e => e.event === 'ready'), 'ready');
  assert.equal(f.metrics().aborts, 0, 'below 128K, native apply waits for idle');
  f.setIdle(true); await f.emit('agent_settled'); await until(() => f.logs.some(e => e.event === 'persisted'), 'persisted');
  const rebuilt = sdk.buildSessionContext(f.branch).messages;
  assert.ok(JSON.stringify(rebuilt).includes('NEW_MESSAGE_MUST_SURVIVE'));
  assert.ok(JSON.stringify(rebuilt).includes(f.currentTool.toolCallId));
  assert.equal(f.branch.filter(e => e.type === 'compaction').length, 1);
  assert.equal(f.branch.find(e => e.type === 'compaction').usage.totalTokens, 10);
  assert.equal(f.sent.length, 0); assert.equal(f.errors.length, 0);
  const fresh = fixture({ persistedEntries: f.branch, tokens: 5000 });
  await fresh.emit('tool_execution_start', fresh.currentTool); assert.equal(fresh.requests.length, 0, 'reload must not repeat first job');
  console.log('PASS: test watermark, low/main model isolation, single job, native idle apply, new tail retained, usage, reload');
}
{
  const f = fixture({ claimed: true, tokens: 127999 });
  await f.emit('tool_execution_start', f.currentTool); assert.equal(f.requests.length, 0);
  f.setTokens(128000); await f.emit('tool_execution_start', f.currentTool); assert.equal(f.requests.length, 1);
  f.finish(); await until(() => f.logs.some(e => e.event === 'ready'), 'async summary ready');
  assert.deepEqual(f.metrics(), { aborts: 0, compacts: 0, synchronousFallbacks: 0 });
  f.add({ type: 'message', message: { role: 'toolResult', toolCallId: f.currentTool.toolCallId, toolName: f.currentTool.toolName,
    content: [{ type: 'text', text: 'TOOL_RETURNED_NORMALLY' }], isError: false, timestamp: Date.now() } });
  const draft = await f.emit('turn_end', { type: 'turn_end', outcome: 'completed', entries: [] });
  assert.equal(draft.entries[0].type, 'compaction');
  assert.equal(draft.continue, undefined);
  f.add(draft.entries[0]); await f.emit('turn_start');
  assert.equal(f.logs.filter(e => e.event === 'handed_off').length, 1);
  assert.ok(JSON.stringify(sdk.buildSessionContext(f.branch).messages).includes('TOOL_RETURNED_NORMALLY'));
  assert.deepEqual(f.sent, []); assert.equal(f.errors.length, 0);
  console.log('PASS: exact 128000 threshold; ready summary applies after the current tools, with no abort or resend');
}
{
  const f = fixture({ empty: true });
  await f.emit('tool_execution_start', f.currentTool); assert.equal(f.requests.length, 0); assert.ok(f.logs.some(e => e.reason === 'nothing_to_compact'));
  assert.ok(!f.branch.some(e => e.type === 'compaction'));
  for (let i = 0; i < 4; i++) { f.message('user', 'Completed content '.repeat(200)); f.message('assistant', [{ type: 'text', text: 'Done '.repeat(100) }]); }
  await f.emit('tool_execution_start', f.nextTool()); assert.equal(f.requests.length, 1, 'first job stays armed until history exists');
  await f.emit('session_shutdown'); assert.equal(f.requests[0].signal.aborted, true); f.finish(); await tick();
  console.log('PASS: no empty request/marker, deferred first job, shutdown cancellation');
}
// Fixed-low jobs must survive main-thinking changes both before and after becoming ready.
// Missing select events also exercise the validation path independently of event suppression.
for (const phase of ['pending', 'ready']) for (const notify of [true, false]) {
  const f = fixture(); await f.emit('tool_execution_start', f.currentTool); f.setTokens(2000);
  if (phase === 'ready') { f.finish(); await until(() => f.logs.some(e => e.event === 'ready'), 'ready before switching'); }
  for (const level of ['medium', 'high']) {
    f.add({ type: 'thinking_level_change', thinkingLevel: level });
    if (notify) await f.emit('thinking_level_select', { level });
    assert.equal(f.requests[0].signal.aborted, false, `${phase}: main thinking must not abort low summary`);
  }
  if (phase === 'pending') { f.finish(); await until(() => f.logs.some(e => e.event === 'ready'), 'ready after switching'); }
  const tail = f.message('user', `RETAIN_TAIL_${phase}_${notify}`);
  f.setIdle(true); await f.emit('agent_settled');
  await until(() => f.logs.some(e => e.event === 'persisted'), 'thinking-independent apply');
  assert.deepEqual(f.metrics(), { aborts: 0, compacts: 1, synchronousFallbacks: 0 });
  assert.equal(f.requests.length, 1, 'no replacement request'); assert.equal(f.requests[0].level, 'low');
  assert.equal(sdk.buildSessionContext(f.branch).thinkingLevel, 'high', 'main selection must remain effective');
  assert.ok(JSON.stringify(sdk.buildSessionContext(f.branch).messages).includes(tail.message.content));
  assert.ok(!f.logs.some(e => e.event === 'invalidated' || e.event === 'native-fallback'));
  assert.ok(f.logs.some(e => e.reason === 'summary-thinking-frozen'), 'retention/alignment must be observable');
  const entry = f.branch.find(e => e.type === 'compaction');
  assert.equal(entry.details.asyncPrefixCompaction.thinkingLevel, 'xhigh', 'original main snapshot remains auditable');
  assert.equal(entry.details.summaryThinkingLevel, 'low', 'actual summary level remains auditable');
}
{
  const f = fixture(); await f.emit('tool_execution_start', f.currentTool); f.setTokens(2000); f.finish();
  await until(() => f.logs.some(e => e.event === 'ready'), 'ready for native hook');
  f.add({ type: 'thinking_level_change', thinkingLevel: 'medium' });
  const result = await f.emit('session_before_compact', { preparation: { settings: { enabled: true, reserveTokens: 4096, keepRecentTokens: 128 } }, reason: 'threshold' });
  assert.ok(result?.compaction, 'native hook must reuse low summary even without select event');
  assert.equal(f.requests.length, 1);
}
console.log('PASS: pending/ready main-thinking switches, missing-event validation, native hook reuse; low summary single request, tail/main selection unchanged');
for (const phase of ['pending', 'ready']) for (const scenario of ['model_select', 'session_tree', 'session_shutdown']) {
  const f = fixture({ tokens: 128000 }); await f.emit('tool_execution_start', f.currentTool);
  // Keep ready fixtures below the forced-application watermark.
  if (phase === 'ready') { f.setTokens(5000); f.finish(); await until(() => f.logs.some(e => e.event === 'ready'), 'ready before invalidation'); }
  await f.emit(scenario); f.finish(); await tick();
  if (phase === 'pending') assert.equal(f.requests[0].signal.aborted, true, scenario);
  assert.ok(f.logs.some(e => e.event === 'invalidated'), `${phase}/${scenario}`);
  assert.equal(f.metrics().compacts, 0);
}
for (const reason of ['session_changed', 'model_changed', 'settings_changed', 'first_kept_missing', 'snapshot_leaf_missing', 'too_large', 'custom_instructions']) {
  const f = fixture(); await f.emit('tool_execution_start', f.currentTool); f.setTokens(2000); f.finish();
  await until(() => f.logs.some(e => e.event === 'ready'), 'ready for safety checks');
  const settings = { enabled: true, reserveTokens: 4096, keepRecentTokens: 128 };
  if (reason === 'session_changed') f.ctx.sessionManager.getSessionId = () => 'another-session';
  if (reason === 'model_changed') f.ctx.model = { ...model, id: 'different-model' };
  if (reason === 'settings_changed') settings.keepRecentTokens++;
  if (reason === 'first_kept_missing') f.branch.splice(f.branch.findIndex(e => e.id === f.requests[0].prep.firstKeptEntryId), 1);
  if (reason === 'snapshot_leaf_missing') {
    const callIndex = f.branch.findIndex(e => e.type === 'message' && e.message.content?.some?.(b => b.id === f.currentTool.toolCallId));
    f.branch.splice(callIndex - 1, 1);
  }
  if (reason === 'too_large') f.ctx.model = { ...model, contextWindow: 4097 };
  f.add({ type: 'thinking_level_change', thinkingLevel: 'medium' });
  const result = await f.emit('session_before_compact', { preparation: { settings }, reason: 'threshold', customInstructions: reason === 'custom_instructions' ? 'Different focus' : undefined });
  assert.equal(result, undefined, reason);
  assert.ok(f.logs.some(e => e.event === 'invalidated' && e.reason === reason), `safety retained: ${reason}`);
}
{
  const f = fixture({ tokens: 128000, queued: true }); await f.emit('tool_execution_start', f.currentTool); f.finish(); await tick();
  assert.equal(f.metrics().compacts, 0); f.setQueued(false); f.setIdle(true); await f.emit('agent_settled'); await tick();
  assert.equal(f.metrics().compacts, 1); assert.equal(f.metrics().aborts, 0);
}
{
  const f = fixture({ tokens: 128000 }); await f.emit('tool_execution_start', f.currentTool);
  const result = await f.emit('session_before_compact', { preparation: { settings: { enabled: true, reserveTokens: 4096, keepRecentTokens: 128 } }, reason: 'threshold' });
  assert.equal(result, undefined); assert.equal(f.requests[0].signal.aborted, true); f.finish(); await tick();
  assert.ok(f.logs.some(e => e.event === 'native-fallback')); assert.equal(f.metrics().compacts, 0);
}
{
  const f = fixture({ tokens: 128000, configOverride: { timeoutMs: 20 } }); await f.emit('tool_execution_start', f.currentTool);
  await until(() => f.requests[0].signal.aborted, 'timeout'); f.finish(); await tick();
  assert.ok(f.logs.some(e => e.event === 'invalidated' && e.reason === 'timeout')); assert.equal(f.metrics().compacts, 0);
}
{
  const f = fixture({ build: async () => { throw Error('fixture provider failure'); } }); await f.emit('tool_execution_start', f.currentTool); await tick();
  assert.ok(f.logs.some(e => e.event === 'failed')); assert.equal(f.metrics().compacts, 0);
}
for (const level of ['high', 'xhigh', 'max']) {
  const done = { summary: 'Request-level native fallback.', firstKeptEntryId: 'kept', tokensBefore: 50000, details: {} };
  const f = fixture({ configOverride: deployedConfig, build: async () => done });
  f.ctx.thinkingLevel = level;
  await f.emit('context_with_system', { messages: [] });
  // Native fallback must retain the captured request tier even if selection changed before compaction.
  f.ctx.thinkingLevel = 'medium';
  const out = await f.emit('session_before_compact', { preparation: { messagesToSummarize: [], turnPrefixMessages: [], tokensBefore: 50000 }, reason: 'overflow', signal: new AbortController().signal });
  assert.equal(out?.compaction, done);
  assert.equal(f.requests[0].level, level);
}
console.log('PASS: native overflow fallback follows captured high/xhigh/max despite later main-selection change');
console.log('PASS: model/session/settings/boundary/budget/instructions/tree/shutdown invalidation, queue protection, native fallback, timeout, failure logging; reviewed hashes verified');
