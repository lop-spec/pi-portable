import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { FREEHAND_CONTROL, FREEHAND_ORIGIN, bootstrapFreehandScript, forwardFreehand, freehandFolder, parseFreehandEndpoint, samePiControl, startFreehand } from '../src/desktop/freehand-runtime.mjs';

const token = 'example-test-token-1234567890123456';
const local = port => `http://127.0.0.1:${port}`;
const state = (port, host = local(port)) => JSON.stringify({ url: `${host}/?token=${token}`, version: '0.1.1' });

test('upstream daemon endpoint must be a token-bearing local address', () => {
  assert.deepEqual(parseFreehandEndpoint(state(32123)), { port: 32123, token });
  assert.throws(() => parseFreehandEndpoint(state(32123, 'http://192.0.2.10:32123')), /地址/u);
  assert.throws(() => parseFreehandEndpoint(JSON.stringify({ url: `${local(32123)}/?token=short` })), /地址/u);
});

test('Windows paths use WSL conversion and cannot silently change the project', async () => {
  const calls = [];
  const folder = '/mnt/c/Some Project/材料';
  const run = async args => { calls.push(args); return folder; };
  assert.equal(await freehandFolder(null, run), null);
  assert.equal(await freehandFolder('C:/Some Project/材料', run), folder);
  assert.deepEqual(calls, [['/usr/bin/wslpath', '-a', '-u', 'C:\\Some Project\\材料'], ['/usr/bin/test', '-d', folder]]);
  await assert.rejects(freehandFolder('relative', run));
  await assert.rejects(freehandFolder('C:/missing', async args => { if (args[0] === '/usr/bin/test') throw new Error(); return '/mnt/c/missing'; }));
});

test('only the Pi renderer can send agent switch commands, even when Electron omits Origin', () => {
  const pi = 'https://piweb.invalid';
  const request = init => new Request(pi + FREEHAND_CONTROL, { method: 'POST', ...init });
  assert.equal(samePiControl(request({ headers: { origin: pi } }), pi), true);
  assert.equal(samePiControl(request({ mode: 'same-origin', referrer: pi + '/' }), pi), true);
  assert.equal(samePiControl(request({ headers: { origin: FREEHAND_ORIGIN }, referrer: pi + '/' }), pi), false);
  assert.equal(samePiControl(request({ mode: 'same-origin', referrer: pi + '/', headers: { 'sec-fetch-site': 'cross-site' } }), pi), false);
});

test('native project selection only changes the launch preferences', () => {
  const cwd = '/mnt/c/demo"; localStorage.clear(); //';
  const data = new Map([['freehand.lastSession', 'old-session'], ['draft', 'leave it alone']]);
  vm.runInNewContext(bootstrapFreehandScript(cwd), { localStorage: { setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) } });
  assert.deepEqual([...data], [['draft', 'leave it alone'], ['freehand.cwd', cwd]]);
});

test('full upstream requests, streaming output and real stop route pass unchanged; no token crosses to the Pi page', async t => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, host: req.headers.host, auth: req.headers.authorization, origin: req.headers.origin, cookie: req.headers.cookie, body });
    if (req.url === '/api/sessions/abc/events') {
      res.setHeader('content-type', 'text/event-stream');
      res.write('event: token\ndata: first\n\n');
      setImmediate(() => res.end('event: token\ndata: second\n\n'));
    } else res.end('{"ok":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const cli = [];
  const endpoint = await startFreehand(async args => { cli.push(args); return state(port); });
  assert.deepEqual(cli, [['/opt/freehand/bin/python', '/opt/piweb-freehand/model-relay.py', 'ensure'], ['/home/freehand/.local/bin/freehand', 'web', '--background']]);
  const stream = await forwardFreehand(new Request(FREEHAND_ORIGIN + '/api/sessions/abc/events'), endpoint);
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  assert.equal(await stream.text(), 'event: token\ndata: first\n\nevent: token\ndata: second\n\n');
  for (const action of ['prompt', 'stop']) {
    const body = JSON.stringify({ text: '保留上下文', images: [{ data: 'AA==' }] });
    const accepted = await forwardFreehand(new Request(`${FREEHAND_ORIGIN}/api/sessions/abc/${action}`, {
      method: 'POST', headers: { origin: FREEHAND_ORIGIN, 'content-type': 'application/json', cookie: 'pi=do-not-forward' }, body,
    }), endpoint);
    await accepted.text();
    assert.deepEqual(requests.at(-1), { url: `/api/sessions/abc/${action}`, host: `127.0.0.1:${port}`, auth: `Bearer ${token}`,
      origin: local(port), cookie: undefined, body });
  }
  const foreign = await forwardFreehand(new Request(`${FREEHAND_ORIGIN}/api/ping`, { headers: { origin: 'https://piweb.invalid' } }), endpoint);
  assert.equal(foreign.status, 403);
  assert.equal(requests.length, 4);
});
