import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { localFetch } from './local-http.mjs';

export const FREEHAND_ORIGIN = 'https://freehand.piweb.invalid';
export const FREEHAND_CONTROL = '/__pi_desktop_freehand';
const distro = 'PiWebFreehand';
const bin = '/home/freehand/.local/bin/freehand';
const capture = promisify(execFile);

async function wsl(args, timeout = 60000) {
  const exe = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
  try {
    const { stdout } = await capture(exe, ['--distribution', distro, '--user', 'freehand', '--cd', '/home/freehand', '--exec', ...args], {
      windowsHide: true, timeout, encoding: 'utf8', env: { ...process.env, WSL_UTF8: '1' },
    });
    return stdout.trim();
  } catch (error) {
    const detail = `${error.stderr || ''} ${error.stdout || ''}`.replaceAll('\0', '');
    if (/WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED|HCS_E_HYPERV_NOT_INSTALLED/u.test(detail)) {
      throw new Error('Windows 的 Linux 子系统尚未生效。重启 Windows 后再试。');
    }
    if (/WSL_E_DISTRO_NOT_FOUND/u.test(detail)) throw new Error('Freehand 的 Linux 环境还没有装好。');
    throw new Error('Freehand 服务启动失败。请重试；若仍失败，请检查本机 Freehand 安装。');
  }
}

export function parseFreehandEndpoint(output) {
  const state = JSON.parse(output);
  const url = new URL(state.url);
  const token = url.searchParams.get('token');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.username || url.password || !/^[A-Za-z0-9_-]{24,128}$/u.test(token || '')) {
    throw new Error('Freehand 返回的本地服务地址无效。');
  }
  return { port: Number(url.port), token };
}

export async function freehandFolder(cwd, run = wsl) {
  if (cwd === null || cwd === undefined) return null;
  if (typeof cwd !== 'string' || !/^[A-Za-z]:[\\/]/u.test(cwd) || /[\u0000-\u001f]/u.test(cwd)) {
    throw new Error('Freehand 需要一个本机 Windows 项目路径。');
  }
  const folder = await run(['/usr/bin/wslpath', '-a', '-u', path.win32.normalize(cwd)]);
  if (!folder.startsWith('/') || /[\u0000-\u001f]/u.test(folder)) throw new Error('Freehand 无法识别该项目文件夹。');
  try { await run(['/usr/bin/test', '-d', folder]); }
  catch { throw new Error('Freehand 无法打开该项目文件夹。'); }
  return folder;
}

export async function startFreehand(run = wsl) {
  await run(['/opt/freehand/bin/python', '/opt/piweb-freehand/model-relay.py', 'ensure']);
  const endpoint = parseFreehandEndpoint(await run([bin, 'web', '--background']));
  const answer = await forwardFreehand(new Request(`${FREEHAND_ORIGIN}/api/ping`, { signal: AbortSignal.timeout(5000) }), endpoint).catch(() => null);
  if (!answer?.ok) throw new Error('Freehand 已启动，但 Windows 连不上它的本机窗口。');
  await answer.body?.cancel();
  return endpoint;
}

export function samePiControl(request, origin) {
  if (request.method !== 'POST' || new URL(request.url).pathname !== FREEHAND_CONTROL || new URL(request.url).origin !== origin) return false;
  const from = request.headers.get('origin');
  if (from !== null) return from === origin;
  if (request.mode !== 'same-origin' && request.mode !== 'cors') return false;
  if (request.headers.get('sec-fetch-site') === 'cross-site') return false;
  try { return new URL(request.referrer).origin === origin; } catch { return false; }
}

export function bootstrapFreehandScript(folder) {
  // Upstream's web startup reads these two preferences. Start a new conversation
  // without deleting the old conversation, the project's draft, or any agent data.
  const literal = JSON.stringify(folder === null ? 'null' : folder);
  return `localStorage.setItem('freehand.cwd',${literal}); localStorage.removeItem('freehand.lastSession');`;
}

export async function forwardFreehand(request, endpoint) {
  const url = new URL(request.url);
  const origin = request.headers.get('origin');
  if (url.origin !== FREEHAND_ORIGIN || (origin !== null && origin !== FREEHAND_ORIGIN)) return new Response(null, { status: 403 });
  const headers = new Headers(request.headers);
  // The desktop holds the random server token. It must not become part of a
  // renderer URL, a Pi request, a redirect or a serialised desktop preference.
  headers.delete('cookie');
  headers.delete('referer');
  // Python's upstream handler reads Content-Length, not chunked request bodies.
  // The renderer protocol does not always supply that header (SSE replies still stream).
  const body = request.body ? await request.arrayBuffer() : null;
  if (body) headers.set('content-length', String(body.byteLength));
  const host = `127.0.0.1:${endpoint.port}`;
  return localFetch(new Request(url, { method: request.method, headers, body, signal: request.signal }),
    undefined, { hostname: '127.0.0.1', port: endpoint.port }, {
    host, extraHeaders: { authorization: `Bearer ${endpoint.token}`, ...(origin && { origin: `http://${host}` }) },
  });
}
