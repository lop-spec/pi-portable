import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { localFetch, memoryConnection } from './local-http.mjs';
import { configurePiTransport } from './pi-transport.mjs';

import { forwardGoalRequest, GOAL_KEY_HEADER, goalKeyMatches } from './goal-execution.mjs';

const { data, packageRoot, pipe, secret, goalKey, accountHomes, egress, appHome } = await new Promise((resolve, reject) => {
  process.once('message', resolve);
  process.once('disconnect', reject);
});
process.once('disconnect', () => process.exit(0));
// Next resolves parts of its build manifests relative to cwd. Match the upstream CLI,
// especially when the desktop shell lives on C: and the pinned Pi Web build is on D:.
process.chdir(packageRoot);
const { cache, fetchRoute: modelFetch } = await configurePiTransport({ data, appHome, accountHomes, egress });
const requireFromApp = createRequire(path.join(packageRoot, 'package.json'));
const web = http.createServer({ requestTimeout: 0 });
const upstream = { createConnection: memoryConnection(web) };
function fetchRoute(input, init) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === 'http://127.0.0.1:30140' || url.origin === 'https://piweb.invalid') {
    return localFetch(input, init, upstream, { host: 'piweb.invalid', extraHeaders: { 'x-forwarded-proto': 'https' } });
  }
  return modelFetch(input, init);
}
globalThis.fetch = fetchRoute;
const next = requireFromApp('next');
const app = next({ dev: false, dir: packageRoot, hostname: 'piweb.invalid', httpServer: web, customServer: true });
await app.prepare();
const nextHandler = app.getRequestHandler();
web.on('request', (req, res) => void nextHandler(req, res).catch(error => {
  console.error('Pi Web Next request failed:', error?.stack || error);
  if (!res.headersSent) res.writeHead(500);
  if (!res.writableEnded) res.end();
}));
const { PiWebUiProxy } = await import('../piweb-ui-proxy.mjs');
const proxy = new PiWebUiProxy({ dataRoot: data, logFile: path.join(cache, 'desktop-ui.log'), piWebPackageRoot: packageRoot,
  accountAutoResetDesktopOrigin: 'https://piweb.invalid', // requests reach this instance only over authenticated IPC
  accountUsageReuseMs: 0, // the bridge owns quota freshness; no second snapshot cache on successful reads
  fetchImpl: fetchRoute, webRequest: (opts, cb) => http.request({ ...opts, ...upstream }, cb) });
const expected = Buffer.from(secret);
const server = http.createServer({ requestTimeout: 0 }, (req, res) => {
  if (req.headers[GOAL_KEY_HEADER] !== undefined) {
    if (!goalKeyMatches(req.headers[GOAL_KEY_HEADER], goalKey)) { res.writeHead(403); res.end(); return; }
    void forwardGoalRequest(req, res, fetchRoute).catch(() => {
      if (!res.headersSent) res.writeHead(502);
      if (!res.writableEnded) res.end();
    });
    return;
  }
  const supplied = Buffer.from(String(req.headers['x-pi-desktop-key'] || ''));
  if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) { res.writeHead(403); res.end(); return; }
  delete req.headers['x-pi-desktop-key'];
  req.headers.host = 'piweb.invalid';
  req.headers['x-forwarded-proto'] = 'https';
  // These optional actions use network-dependent browser login or the legacy relay.
  if (/^\/(?:api\/(?:app-update|push)(?:\/|\?|$)|__pi_account_login(?:\?|$))/u.test(req.url)) {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: '此功能不在 Pi Web 桌面版的 Codex 模式中启用' }));
    return;
  }
  Promise.resolve(proxy.handlePublicProxy(req, res)).catch(() => {
    if (!res.headersSent) res.writeHead(502);
    if (!res.writableEnded) res.end();
  });
});
server.on('error', error => {
  process.send?.({ type: 'fatal', message: error.code || 'IPC_LISTEN_FAILED' });
  process.exitCode = 1;
  process.disconnect();
});
server.listen(pipe, () => process.send?.({ type: 'ready', pid: process.pid }));
