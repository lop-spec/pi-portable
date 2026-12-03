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
import { GOAL_KEY_HEADER, goalKeyMatches } from '../src/desktop/goal-execution.mjs';

const fixture = { token: 'fixture-codex', accountId: 'fixture-account' };
const body = JSON.stringify({ model: 'fixture', instructions: 'untouched', input: [{ type: 'message', role: 'user', content: '中文' }], tools: [{ type: 'function', name: 'bash' }] });

test('private gateway preserves model requests and does not forward caller authentication', async t => {
  const requests = [];
  const fetch = async (url, init) => {
    const request = new Request(url, init);
    requests.push({ url, identity: request.headers.get('authorization'), account: request.headers.get('chatgpt-account-id'), affinity: request.headers.get('session_id'), body: await request.text() });
    return new Response('event: response.completed\ndata: {}\n\n', { headers: { 'content-type': 'text/event-stream', 'set-cookie': 'never-forwarded' } });
  };
  const server = http.createServer((req, res) => void forwardFreehandModel(req, res, fetch, () => fixture));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await globalThis.fetch(base + '/v1/responses', { method: 'POST', body, headers: { authorization: 'Bearer do-not-forward', 'content-type': 'application/json', session_id: 'same-session' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.match(await response.text(), /response.completed/u);
  assert.deepEqual(requests, [{ url: 'http://127.0.0.1:8794/v1/responses', identity: 'Bearer fixture-codex', account: 'fixture-account', affinity: 'same-session', body }]);
  assert.equal((await globalThis.fetch(base + '/v1/models', { headers: { origin: 'https://piweb.invalid' } })).status, 403);
  assert.equal((await globalThis.fetch(base + '/accounts')).status, 403);
  assert.equal(requests.length, 1);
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
