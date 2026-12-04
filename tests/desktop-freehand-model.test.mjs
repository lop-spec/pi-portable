import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { forwardFreehandModel } from '../src/freehand-desktop/model-http.mjs';
import { createFreehandModelRuntime } from '../src/freehand-desktop/pi-models.mjs';
import { piContext } from '../src/freehand-desktop/responses.mjs';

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

test('web model streams keep alive, reconnect to one submission, and really cancel on Stop', async t => {
  const { setTimeout: delay } = await import('node:timers/promises');
  const { createModelTurns } = await import('../src/freehand-desktop/model-turns.mjs');
  const turns = createModelTurns({ heartbeatMs: 15 });
  let submits = 0, aborts = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const models = { request: async (_body, _session, signal) => ({ model: other,
    async *open() {
      submits++;
      signal.addEventListener('abort', () => { aborts++; }, { once: true });
      yield { type: 'text_delta', contentIndex: 0, delta: 'once' };
      await Promise.race([gate, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))]);
      if (!signal.aborted) yield { type: 'done', reason: 'stop', message: { content: [{type:'toolCall', name:'bash', id:'one-tool', arguments:{command:'true'}}] } };
    },
  }) };
  const server = http.createServer(async (req, res) => {
    const abort = new AbortController(); res.once('close', () => abort.abort());
    if (req.method === 'DELETE') { turns.close(req.headers['x-freehand-turn'], req.headers['x-freehand-consumed'] === '1'); res.writeHead(204).end(); return; }
    const raw = Buffer.concat(await Array.fromAsync(req));
    try { await turns.reply(req.headers['x-freehand-turn'], res, raw, JSON.parse(raw), 'test', models, abort.signal, Number(req.headers['x-freehand-after'] || 0)); }
    catch (e) { if (!abort.signal.aborted) res.destroy(e); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { release(); server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/v1/responses`;
  const id = 'a'.repeat(32), stopped = 'b'.repeat(32);
  const send = (id, after = 0, resume = false) => fetch(url, { method: 'POST', headers: {
    'content-type': 'application/json', 'x-freehand-turn': id, 'x-freehand-after': String(after), ...(resume ? {'x-freehand-resume':'1'} : {}),
  }, body: JSON.stringify({ model: 'pi-chatgpt-web/example', input: 'test' }) });
  const close = (id, consumed = false) => fetch(url, { method: 'DELETE', headers: { 'x-freehand-turn': id, 'x-freehand-consumed': String(Number(consumed)) } });
  assert.equal((await send('c'.repeat(32), 0, true)).status, 404);
  const reader = (await send(id)).body.getReader();
  const dec = new TextDecoder(); let first = '';
  while (!first.includes('"delta":"once"') || (first.match(/: keep-alive/g) || []).length < 2) first += dec.decode((await reader.read()).value);
  await reader.cancel();
  await delay(20);
  assert.equal(aborts, 0);
  const resumed = await send(id, 1, true);
  const stopReader = (await send(stopped)).body.getReader();
  await stopReader.read();
  assert.equal((await close(stopped)).status, 204);
  assert.equal(aborts, 1);
  await stopReader.cancel();
  assert.equal((await send(stopped, 0, true)).status, 410);
  release();
  const rest = await resumed.text();
  assert.equal(submits, 2, 'one original submission per turn, not one per connection');
  assert.doesNotMatch(rest, /"delta":"once"/);
  assert.equal((rest.match(/"call_id":"one-tool"/g) || []).length, 2); // one in the item event, one in the terminal response
  assert.match(rest, /event: response\.completed/);
  assert.equal((await close(id, true)).status, 204);
  assert.equal(aborts, 1, 'acknowledging a result does not cancel the next web tool round');
});

test('missing web billing usage counts returned output separately, including tool arguments', async t => {
  const { createRequire } = await import('node:module');
  const { encode } = createRequire(new URL('../src/freehand-desktop/package.json', import.meta.url))('gpt-tokenizer/encoding/o200k_base');
  const content = [{ type: 'text', text: 'verified '.repeat(4200) }, { type: 'thinking', thinking: '已核对本地输入。' },
    { type: 'toolCall', id: 'read-input', name: 'bash', arguments: { command: 'cat project.json' } }];
  const models = { request: async () => ({ model: { ...other, provider: 'pi-chatgpt-web' },
    async *open() { yield { type: 'done', reason: 'toolUse', message: { provider: 'pi-chatgpt-web', content,
      usage: { input: 0, output: 0, cost: { total: 0 } } } }; } }) };
  const server = http.createServer((req, res) => void forwardFreehandModel(req, res, models));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/responses`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'pi-chatgpt-web/chatgpt-web-astra', stream: false, input: '核对项目' }) });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.usage.output_tokens, 0, 'provider usage must not be fabricated');
  assert.equal(data.usage.cost_usd, 0);
  assert.equal(data.usage.memory_output_token_source, 'o200k_base');
  assert.equal(data.usage.memory_output_tokens, encode(content[0].text + '\n' + content[1].thinking + '\nbash\n' + JSON.stringify(content[2].arguments)).length);
  assert.ok(data.usage.memory_output_tokens >= 4000);
});
