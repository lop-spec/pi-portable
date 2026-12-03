import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { forwardFreehandModel, modelRoute } from '../src/desktop/freehand-model.mjs';
import { createFreehandModelRuntime } from '../src/desktop/freehand-pi-models.mjs';
import { piContext } from '../src/desktop/freehand-responses.mjs';
import { GOAL_KEY_HEADER, goalKeyMatches } from '../src/desktop/goal-execution.mjs';

const model = { id: 'shared/id', provider: 'fixture-api', api: 'responses', name: 'API model', contextWindow: 300000, input: ['text', 'image'] };
const other = { ...model, provider: 'fixture-web', api: 'web', name: 'Web model' };
const tool = { type: 'function', name: 'bash', parameters: { type: 'object' }, description: 'The real Freehand tool' };
const settings = { getEnabledModels: () => ['fixture*/*'], getDefaultModel: () => other.id, getDefaultProvider: () => other.provider,
  getDefaultThinkingLevel: () => 'high', getModelThinkingLevel: () => undefined, getThinkingBudgets: () => undefined,
  getProviderRetrySettings: () => ({}), getHttpIdleTimeoutMs: () => 20, getWebSocketConnectTimeoutMs: () => 50, getTransport: () => 'auto' };
const body = JSON.stringify({ model: 'fixture-api/shared/id', instructions: 'original prompt', input: [{ type: 'message', role: 'user', content: '中文' }], tools: [tool] });

test('catalogue and inference use the same installed Pi SDK, including extension providers and shared defaults', async t => {
  const calls = [];
  const seenScopes = [];
  const modelRuntime = {
    getAvailable: async () => [model, other], getModels: () => [model, other],
    async *streamSimple(selected, context, options) {
      calls.push({ selected, context, options });
      yield { type: 'text_delta', contentIndex: 0, delta: selected.name };
      const native = { provider: selected.provider, api: selected.api, model: selected.id, content: [
        { type: 'thinking', thinking: 'visible summary', thinkingSignature: 'opaque-provider-signature' },
        { type: 'text', text: selected.name, textSignature: 'opaque-text-signature' },
        { type: 'toolCall', id: 'native-call|fc_item', name: 'bash', arguments: { command: 'pwd' }, thoughtSignature: 'opaque-tool-signature' },
      ], usage: { input: 5, cacheRead: 3, cacheWrite: 2, output: 2, cost: { total: 0.25 } } };
      yield { type: 'done', reason: 'toolUse', message: native };
    },
  };
  const sdk = {
    createAgentSessionServices: async location => {
      assert.deepEqual(location, { cwd: 'agent', agentDir: 'agent' });
      return { modelRuntime, settingsManager: settings };
    },
    resolveModelScopeWithDiagnostics: async (patterns, runtime) => {
      seenScopes.push(patterns);
      return { scopedModels: (await runtime.getAvailable()).map(model => ({ model })) };
    },
  };
  const ai = { clampThinkingLevel: (_model, effort) => effort, getSupportedThinkingLevels: () => ['low', 'high'] };
  const models = createFreehandModelRuntime({ agentDir: 'agent', loadSdk: async () => [sdk, ai] });
  const server = http.createServer((req, res) => void forwardFreehandModel(req, res, models));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const listing = await (await fetch(base + '/v1/models')).json();
  assert.deepEqual(listing.data.map(row => row.id), ['fixture-api/shared/id', 'fixture-web/shared/id']);
  assert.equal(listing.default_model, 'fixture-web/shared/id');
  assert.equal(listing.default_effort, 'high');
  assert.equal(listing.data[0].context_window, 300000);
  assert.deepEqual(seenScopes, [['fixture*/*']]);
  const send = async (id, input) => fetch(base + '/v1/responses', { method: 'POST',
    headers: { 'content-type': 'application/json', session_id: 'same-session' },
    body: JSON.stringify({ ...JSON.parse(body), model: id, reasoning: { effort: 'low' }, ...(input && { input }) }) });
  const response = await send(listing.data[0].id);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/u);
  const events = (await response.text()).match(/^data: (.*)$/gmu).map(row => JSON.parse(row.slice(6)));
  const final = events.find(event => event.type === 'response.completed').response;
  assert.equal(final.usage.input_tokens, 10);
  assert.equal(final.usage.cost_usd, 0.25);
  assert.equal(calls[0].context.systemPrompt, 'original prompt');
  assert.deepEqual(calls[0].context.tools, [{ name: 'bash', description: tool.description, parameters: tool.parameters }]);
  assert.equal(calls[0].options.sessionId, 'same-session');
  assert.equal(calls[0].options.reasoning, 'low');
  const history = [...final.output.map(({ id, ...item }) => item), { type: 'function_call_output', call_id: 'native-call|fc_item', output: 'cwd' }];
  assert.ok((await send(listing.default_model, history)).ok);
  assert.equal(calls[1].selected.provider, 'fixture-web');
  assert.equal(calls[1].context.messages[0].provider, 'fixture-api', 'history preserves the provider that generated it');
  assert.equal(calls[1].context.messages[0].content[0].thinkingSignature, 'opaque-provider-signature');
  assert.equal(calls[1].context.messages[0].content[2].thoughtSignature, 'opaque-tool-signature');
  assert.equal(calls[1].context.messages[1].toolCallId, 'native-call|fc_item');
  const edited = piContext({ input: history.filter(item => item.type !== 'message') }, model);
  assert.equal(edited.messages[0].content.some(block => block.type === 'text'), false, 'deleted text is never restored from signatures');
  const image = piContext({ input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] }] }, model);
  assert.deepEqual(image.messages[0].content[0], { type: 'image', mimeType: 'image/png', data: 'AA==' });
  assert.equal((await fetch(base + '/v1/models', { headers: { origin: 'https://piweb.invalid' } })).status, 403);
  assert.equal((await fetch(base + '/accounts')).status, 403);
});

test('Windows stdio and private pipe preserve early stream output and stop on guest disconnect', { skip: process.platform !== 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piweb-freehand-model-'));
  const pipe = `\\\\.\\pipe\\piweb-desktop-${randomBytes(24).toString('hex')}`;
  const key = randomBytes(32).toString('hex');
  fs.mkdirSync(path.join(dir, 'goal-execution-private'));
  fs.writeFileSync(path.join(dir, 'goal-execution-private/endpoint.json'), JSON.stringify({ version: 1, pipe, token: key }));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let canceled;
  const disconnected = new Promise(resolve => { canceled = resolve; });
  const server = http.createServer(async (req, res) => {
    assert.ok(goalKeyMatches(req.headers[GOAL_KEY_HEADER], key));
    assert.ok(modelRoute(req.method, req.url));
    assert.equal(req.headers.session_id, 'test-session');
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    assert.equal(Buffer.concat(parts).toString(), body);
    res.once('close', canceled);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
  });
  await new Promise(resolve => server.listen(pipe, resolve));
  t.after(() => server.close());
  const relay = fileURLToPath(new URL('../src/desktop/freehand-model.mjs', import.meta.url));
  const child = spawn(process.execPath, [relay, dir, 'POST', '/v1/responses', String(Buffer.byteLength(body)), 'test-session'], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  child.stdin.write(body);
  let seen = '';
  for await (const piece of child.stdout) {
    seen += piece;
    if (seen.includes('data: first')) { child.stdin.end(); await disconnected; break; }
  }
  assert.match(seen, /"status":200/u);
  assert.match(seen, /data: first/u);
});
