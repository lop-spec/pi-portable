import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { localFetch } from '../desktop/local-http.mjs';

// Keep the original virtual origin so Freehand's own renderer preferences can
// move from the old partition. The Pi Web renderer has a different origin.
export const origin = 'https://freehand.piweb.invalid';
export const owns = value => { try { return new URL(value).origin === origin; } catch { return false; } };
const capture = promisify(execFile);

export async function startNative(python, script, profile, piProfile, worker, git) {
  const { stdout } = await capture(python, ['-X', 'utf8', script, profile, piProfile, worker, git], {
    windowsHide: true, timeout: 55000, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  const state = JSON.parse(stdout.trim());
  const url = new URL(state.url);
  const token = url.searchParams.get('token');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.username || url.password || !/^[A-Za-z0-9_-]{24,128}$/u.test(token || '')) {
    throw new Error('Freehand 返回的本机地址无效');
  }
  return { port: Number(url.port), token, version: state.version };
}

export async function forwardNative(request, endpoint) {
  const supplied = request.headers.get('origin');
  if (!owns(request.url) || (supplied !== null && supplied !== origin) || request.headers.get('sec-fetch-site') === 'cross-site') {
    return new Response(null, { status: 403 });
  }
  const headers = new Headers(request.headers);
  headers.delete('cookie');
  headers.delete('referer');
  // Upstream HTTP reads Content-Length, and sends live SSE responses.
  const body = request.body ? await request.arrayBuffer() : null;
  if (body) headers.set('content-length', String(body.byteLength));
  const host = `127.0.0.1:${endpoint.port}`;
  return localFetch(new Request(request.url, { method: request.method, headers, body, signal: request.signal }),
    undefined, { hostname: '127.0.0.1', port: endpoint.port }, {
      host, extraHeaders: { authorization: `Bearer ${endpoint.token}`, ...(supplied && { origin: `http://${host}` }) },
    });
}
