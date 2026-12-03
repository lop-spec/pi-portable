import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { readAccountUsageIdentity } from '../bridge/account-usage.mjs';
import { GOAL_KEY_HEADER } from './goal-execution.mjs';

export const modelRoute = (method, url) => (method === 'GET' && url === '/v1/models') || (method === 'POST' && url === '/v1/responses');
const sessionId = value => typeof value === 'string' && /^[\w-]{1,128}$/u.test(value) ? value : undefined;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
const jsonError = (res, status, message) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: { message } }));
};

export function codexIdentity(agentDir) {
  // Same machine-local file configured for the existing codex-file-auth extension.
  const file = read(path.join(agentDir, 'codex-file-auth.json')).authFile;
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Codex sign-in unavailable');
  const auth = readAccountUsageIdentity(file);
  if (!auth.token || /\s/u.test(auth.token)) throw new Error('Codex sign-in unavailable');
  return { token: auth.token, accountId: auth.accountId };
}

export async function forwardFreehandModel(req, res, fetchBridge, getIdentity) {
  if (req.headers.origin || !modelRoute(req.method, req.url)) return jsonError(res, 403, 'Freehand model route not available');
  const post = req.method === 'POST';
  const contentType = req.headers['content-type'];
  if (post && (!/^application\/json\b/iu.test(contentType || '') || !/^\d+$/u.test(req.headers['content-length'] || ''))) {
    return jsonError(res, 400, 'Expected a Responses API JSON body');
  }
  let auth;
  try { auth = await getIdentity(); }
  catch { return jsonError(res, 401, 'Pi Web 的 Codex 登录未就绪，请检查现有 Codex 连接。'); }
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  const headers = { authorization: `Bearer ${auth.token}`, originator: 'codex_cli_rs',
    ...(auth.accountId && { 'chatgpt-account-id': auth.accountId }),
    ...(post && { 'content-type': contentType, 'content-length': req.headers['content-length'], accept: 'text/event-stream' }),
    ...(sessionId(req.headers.session_id) && { session_id: req.headers.session_id }),
  };
  try {
    const response = await fetchBridge(`http://127.0.0.1:8794${req.url}`, {
      method: req.method, headers, signal: abort.signal, ...(post && { body: Readable.toWeb(req), duplex: 'half' }),
    });
    const outgoing = Object.fromEntries([...response.headers].filter(([name]) => ['content-type', 'retry-after'].includes(name)));
    // The subscription endpoint sometimes returns a successful SSE stream without this header.
    outgoing['content-type'] ||= post && response.ok ? 'text/event-stream' : 'application/json';
    res.writeHead(response.status, outgoing);
    res.flushHeaders();
    if (response.body) await pipeline(Readable.fromWeb(response.body), res);
    else res.end();
  } catch {
    if (abort.signal.aborted || res.destroyed) return;
    if (res.headersSent) res.destroy();
    else jsonError(res, 502, 'Pi Web 无法连到当前 Codex 服务。');
  }
}

function desktopEndpoint(profile) {
  const value = read(path.join(profile, 'goal-execution-private', 'endpoint.json'));
  if (value?.version !== 1 || !/^\\\\\.\\pipe\\piweb-desktop-[a-f0-9]{48}$/u.test(value.pipe) || !/^[a-f0-9]{64}$/u.test(value.token)) {
    throw new Error('Pi Web desktop model connection is not ready');
  }
  return value;
}

// Called by the WSL loopback adapter, using Windows stdio integration, not a
// Windows TCP listener. Input reaches the pipe unchanged. Keeping stdin open
// after the declared bytes lets the Linux side signal a disconnected client.
async function stdioRelay(profile, method, route, length, affinity) {
  if (!modelRoute(method, route) || !/^\d+$/u.test(length || '') || !Number.isSafeInteger(Number(length))) throw new Error('Unsupported Freehand model request');
  const { pipe, token } = desktopEndpoint(profile);
  let left = Number(length), completed = false;
  const abort = new AbortController();
  const keepOpen = new Promise((resolve, reject) => {
    const req = http.request({ socketPath: pipe, method, path: route, agent: false, signal: abort.signal,
      headers: { [GOAL_KEY_HEADER]: token, ...(method === 'POST' && { 'content-type': 'application/json', 'content-length': length }),
        ...(sessionId(affinity) && { session_id: affinity }) },
    }, async res => {
      try {
        const meta = { status: res.statusCode, contentType: res.headers['content-type'], retryAfter: res.headers['retry-after'] };
        if (!process.stdout.write(JSON.stringify(meta) + '\n')) await once(process.stdout, 'drain');
        await pipeline(res, process.stdout, { end: false });
        completed = true;
        resolve();
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    if (!left) req.end();
    process.stdin.on('data', chunk => {
      if (!left || chunk.length > left) { abort.abort(); return; }
      left -= chunk.length;
      if (!req.write(chunk) && left) {
        process.stdin.pause();
        req.once('drain', () => process.stdin.resume());
      }
      if (!left) req.end();
    });
    process.stdin.once('end', () => { if (!completed) abort.abort(); });
    process.stdin.once('error', () => abort.abort());
  });
  try { await keepOpen; } finally { process.stdin.destroy(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await stdioRelay(...process.argv.slice(2)); }
  catch { process.exitCode = 1; } // No credential, request body or endpoint diagnostics go to stdout/stderr.
}
