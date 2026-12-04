import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { forwardFreehandModel } from '../src/freehand-desktop/model-http.mjs';

let starts = 0, drops = 0, stops = 0;
const command = await Array.fromAsync(process.stdin.setEncoding('utf8')).then(chunks => chunks.join(''));
const model = { id: 'reconnect', api: 'web', provider: 'pi-chatgpt-web' };
const models = { async request(body, _session, signal) {
  return { model, async *open() {
    starts++;
    const mode = body.input;
    signal.addEventListener('abort', () => { stops++; }, { once: true });
    yield { type: 'text_delta', contentIndex: 0, delta: 'one' };
    if (mode === 'stop') {
      await once(signal, 'abort');
      return;
    }
    await delay(250);
    yield { type: 'done', reason: 'toolUse', message: { ...model, model: model.id,
      content: [{ type: 'toolCall', id: 'write-once', name: 'bash', arguments: { command } }] } };
  } };
} };
const server = http.createServer((req, res) => {
  if (req.url === '/stats') return res.end(JSON.stringify({ starts, drops, stops }));
  if (req.method === 'POST' && !drops) {
    const original = res.write.bind(res);
    res.write = (chunk, ...args) => {
      const ok = original(chunk, ...args);
      if (chunk.includes('"delta":"one"') && !drops) {
        drops++;
        setTimeout(() => res.destroy(), 35);
      }
      return ok;
    };
  }
  void forwardFreehandModel(req, res, models);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
console.log(server.address().port);
