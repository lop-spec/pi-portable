import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { json, streamPiResponse } from './freehand-responses.mjs';
import { GOAL_KEY_HEADER } from './goal-execution.mjs';

export const modelRoute = (method, url) => (method === 'GET' && url === '/v1/models') || (method === 'POST' && url === '/v1/responses');
const sessionId = value => typeof value === 'string' && /^[\w-]{1,128}$/u.test(value) ? value : undefined;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
function jsonError(res, status, message) {
  return json(res, status, { error: { message } });
}

export async function forwardFreehandModel(req, res, models) {
  if (req.headers.origin || !modelRoute(req.method, req.url)) return jsonError(res, 403, 'Freehand model route not available');
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  try {
    if (req.method === 'GET') {
      const catalog = await models.catalog(abort.signal);
      if (!abort.signal.aborted) json(res, 200, catalog);
      return;
    }
    if (!/^application\/json\b/iu.test(req.headers['content-type'] || '') || !/^\d+$/u.test(req.headers['content-length'] || '')) {
      return jsonError(res, 400, 'Expected a Responses API JSON body');
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks)); }
    catch { return jsonError(res, 400, 'Expected valid JSON.'); }
    if (!body || Array.isArray(body) || typeof body !== 'object') return jsonError(res, 400, 'Expected a Responses request object.');
    await streamPiResponse(res, body, sessionId(req.headers.session_id), models, abort.signal);
  } catch {
    if (abort.signal.aborted || res.destroyed) return;
    if (res.headersSent) res.destroy();
    else jsonError(res, 502, 'Pi Web could not load this model connection.');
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
